/**
 * Unregistering the index status column.
 *
 * Zotero namespaces a plugin column's dataKey with the plugin ID before
 * storing it, and registerColumns() returns that namespaced key: verified on
 * Zotero 10.0.9, where the column is stored as
 * `zotseek\@zotero\.org-zotseek-index-status` and the plain
 * `zotseek-index-status` is unknown. Unregistering with the plain key logged
 * "Can't remove unknown option" every time the plugin was disabled, removed
 * or updated, and the column only went away because Zotero's own shutdown
 * observer removes a plugin's columns after its shutdown hook has run.
 */

import './helpers/zotero-stub';
import { installZoteroStub } from './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { RequestStatus } from '../src/core/storage-types';
import { ItemTreeIndexColumn } from '../src/ui/item-tree-column';
import matrix from '../docs/indexing/matrix.json';

// What Zotero returns: CSS.escape(`${pluginID}-${dataKey}`)
const NAMESPACED_KEY = 'zotseek\\@zotero\\.org-zotseek-index-status';

test('unregisters the column under the key Zotero returned when registering it', async () => {
  const stub = installZoteroStub({ 'zotseek.indexStatusColumn.firstShown': true });
  stub.getMainWindow = () => null;
  const unregistered: unknown[] = [];
  stub.ItemTreeManager = {
    registerColumn: () => NAMESPACED_KEY,
    unregisterColumn: (keys: unknown) => { unregistered.push(keys); },
  };

  const column = new ItemTreeIndexColumn();
  await column.register({} as any);
  await column.unregister();

  assert.deepEqual(unregistered, [NAMESPACED_KEY]);
});

test('native column settings preserve user choices and refresh every library view', async () => {
  const z = installZoteroStub();
  const calls: string[] = [];
  let settings: any = { title: { width: '170' } };
  const makeView = (name: string) => ({
    prefsId: 'main',
    async reloadColumnPrefs() { calls.push(name + ':reload'); },
    invalidateRowCache(all: boolean) { assert.equal(all, true); calls.push(name + ':rows'); },
    tree: { invalidate() { calls.push(name + ':paint'); } },
  });
  const a = makeView('a'), b = makeView('b');
  const pane = {
    libraryViews: [{ itemsView: a }, { itemsView: b }], itemsView: a,
    getItemTreeColumnPrefs() { return settings; },
    setItemTreeColumnPrefs(_: string, prefs: any) { settings = prefs; },
  };
  z.getMainWindow = () => ({ ZoteroPane: pane });
  z.getMainWindows = () => [z.getMainWindow()];
  z.ItemTreeManager = { registerColumn: () => NAMESPACED_KEY, unregisterColumn() {} };
  const column = new ItemTreeIndexColumn();
  await column.register({} as any);
  assert.deepEqual(settings, { title: { width: '170' }, [NAMESPACED_KEY]: { hidden: false } });
  settings[NAMESPACED_KEY].hidden = true;
  z.Prefs.clear('zotseek.indexStatusColumn.firstShown', true);
  await column.onViewReady(pane, b);
  assert.equal(settings[NAMESPACED_KEY].hidden, true);
  column.invalidate([1]);
  column.invalidate([2]);
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.deepEqual(calls, ['a:reload', 'a:rows', 'a:paint', 'b:rows', 'b:paint']);
  await column.unregister();
});

const tick = () => new Promise(resolve => setImmediate(resolve));

async function columnFixture() {
  const z = installZoteroStub({ 'zotseek.indexStatusColumn.firstShown': true });
  const item = {
    id: 1, key: 'TEST0001', libraryID: 1, dateModified: '2026-03-16 10:00:00',
    title: 'Paper', abstract: 'Abstract', isRegularItem: () => true,
    getDisplayTitle() { return this.title; }, getField() { return this.abstract; },
    tag: '', getTags() { return [{ tag: this.tag }]; },
  };
  const row: RequestStatus = {
    libraryKey: 'user', itemKey: item.key, tracked: true, indexedAt: '2026-03-16T11:00:00.000Z',
    needsRetry: false, needsUpdate: false, covered: true, searchable: true, wasTruncated: false,
    column: { title: item.title, abstract: item.abstract },
  };
  z.getMainWindow = () => null;
  z.Items.get = () => item;
  z.Libraries.userLibraryID = 1;
  z.Items.getIDFromLibraryAndKey = () => item.id;
  z.Libraries.get = () => ({ libraryType: 'user' });
  const observers = new Map<string, () => void>();
  z.Prefs.registerObserver = (key: string, notify: () => void) => { observers.set(key, notify); return key; };
  z.Prefs.unregisterObserver = (key: string) => observers.delete(key);
  let options: any;
  z.ItemTreeManager = {
    registerColumn(value: any) { options = value; return NAMESPACED_KEY; },
    unregisterColumn() {},
  };
  const column = new ItemTreeIndexColumn();
  await column.register({ getRequestStatus: async () => [row] } as any);
  const doc = { createElement: () => ({
    dataset: {}, style: {}, attributes: {} as Record<string, string>, textContent: '',
    append(child: any) { this.textContent = child.textContent; },
    setAttribute(key: string, value: string) { this.attributes[key] = value; },
  }) };
  const cell = (parent = item) => options.renderCell(0, options.dataProvider(parent),
    { className: 'status' }, false, doc);
  const read = async () => { cell(); await tick(); return cell(); };
  assert.equal(cell().dataset.state, 'loading');
  await tick();
  return { z, column, item, row, cell, read, prefs: z.prefs, observers };
}

test('alpha-10 renders both ends of 109 direct and 15 adapted matrix cases', async t => {
  const { z, item, column, row, prefs, read } = await columnFixture();
  t.after(() => column.unregister());
  type Facts = typeof matrix.profiles.new;
  const profiles: Record<string, Facts> = matrix.profiles;
  const effects: Record<string, { set: Partial<Facts> }> = matrix.effects;
  z.Items.get = (id: number) => id === 1 ? item : {
    id, key: 'CHILD00' + id, parentID: 1, isPDFAttachment: () => id === 4,
    isSnapshotAttachment: () => id === 2, isNote: () => id === 3,
  };
  // Supply facts independently for each request. The source and transaction
  // tests exercise how these facts arise. A matching cell cannot prove T101.
  async function check(id: string, request: string, f: Facts, state: string, previous = false) {
    assert.match(request, /^[AB]:[RT][+-]$/, id);
    prefs.set('zotseek.embeddingModel', request.startsWith('A:') ? 'nomic-embed-text-v1.5' : 'bge-m3');
    prefs.set('zotseek.indexingMode', request.includes(':R') ? 'abstract' : 'full');
    prefs.set('zotseek.indexNotes', request.endsWith('+'));
    item.tag = f.X ? 'zotseek-exclude' : '';
    item.isRegularItem = () => !['child', 'removed', 'access_lost'].includes(f.context);
    z.Items.getIDFromLibraryAndKey = () => ['loading', 'unresolved'].includes(f.context) ? false : item.id;
    Object.assign(row, {
      needsUpdate: !!f.U, needsRetry: !!f.R, searchable: !!f.P, wasTruncated: !!f.L,
      indexedAt: f.H && !previous ? '2027-01-02' : null,
      covered: !!(!previous && f.K && f.H && (f.P || f.V) && !f.U && !f.R),
    });
    row.column!.previous = f.E || previous
      ? { mode: id === 'T100' ? 'full' : 'abstract', includeChildNotes: false, wasTruncated: false, current: true }
      : undefined;
    column.invalidate([item.id]);
    const result = await read();
    const expected = state === 'WAIT' ? 'loading' : state === 'OUT' ? undefined : state;
    assert.equal(result.dataset.state, expected, id + ' ' + request);
    assert.equal(result.title?.includes('zotseek-column-previous') ?? false, previous, id);
  }
  const [header, ...plan] = readFileSync('docs/indexing/alpha-10-cases.csv', 'utf8').trimEnd().split(/\r?\n/);
  assert.equal(header, 'id,scope,start,selected,native_check');
  assert.equal(plan.length, matrix.cases.length);
  const totals = { direct: 0, adapted: 0, deferred: 0, rejected: 0 };
  const pendingSelection: Record<string, string> = { T99: 'A:T-', T100: 'A:T+' };
  for (const [i, c] of matrix.cases.entries()) {
    const [id, scope, start, selected, evidence, ...extra] = plan[i].split(',');
    assert.equal(id, c.id);
    assert.equal(extra.length, 0, id);
    assert.match(evidence, /^(storage|column|requests|sources|counts|access)?$/, id);
    const deferred = ['T34', 'T39', 'T40'].includes(id);
    const adapted = c.effective_request.includes(':I') || id === 'T99';
    const kind = c.status === 'rejected' ? 'rejected'
      : deferred ? 'deferred' : adapted ? 'adapted' : 'direct';
    assert.equal(scope, kind, id);
    totals[kind]++;
    if (deferred) {
      assert.deepEqual([start, selected, evidence], ['', '', ''], id);
      continue;
    }
    if (kind === 'rejected') {
      assert.equal(id, 'T102');
      continue;
    }

    // T84 needs a mode that excludes PDFs. T99 and T100 select a new
    // preference while the earlier request remains the only verified one.
    const project = (r: string) => r.replace(':I', id === 'T84' ? ':R' : ':T');
    assert.equal(start, project(c.initial_request), id);
    assert.equal(selected, pendingSelection[id] ?? project(c.effective_request), id);
    Object.assign(item, {
      getAttachments: () => ['T98', 'T99'].includes(id) ? [] : id === 'T84' ? [4] : [2],
      getNotes: () => id === 'T100' ? [] : [3],
    });
    await check(id, start, profiles[c.initial_profile], c.initial_state);
    const before = profiles[c.target_profile];
    const blocked = before.X && matrix.blocked_effects_when_excluded.includes(c.effect);
    const after = blocked ? before : { ...before, ...effects[c.effect].set };
    await check(id, selected, after, c.expected, id in pendingSelection);
  }
  assert.deepEqual(totals, { direct: 109, adapted: 15, deferred: 3, rejected: 1 });
});

test('T105–T107 a temporarily unresolved item resumes without waiting for cache expiry', async t => {
  const { column, cell, read, z, row } = await columnFixture();
  t.after(() => column.unregister());
  z.Items.getIDFromLibraryAndKey = () => false;
  assert.equal(cell().dataset.state, 'loading');
  row.needsRetry = true;
  z.Items.getIDFromLibraryAndKey = () => 1;
  assert.equal((await read()).dataset.state, 'N7');
});

test('#253 a change of date triggers a background check, only changed summary inputs require an update', async t => {
  const { column, item, cell, read } = await columnFixture();
  t.after(() => column.unregister());
  for (const date of ['2026-03-16 10:59:59', '2026-03-16 11:00:00', '2026-03-16 11:00:01',
    '2026-03-16T11:00:00Z', '2026-03-16T13:00:00+02:00', '2026-03-16T11:00:00.001Z',
    '2026-03-17 01:00:00', 'invalid']) {
    item.dateModified = date;
    assert.equal(cell().textContent, '✓');
    assert.equal((await read()).textContent, '✓', date);
  }
  item.title = 'Revised title';
  item.dateModified = '2026-03-18 00:00:00';
  assert.equal((await read()).textContent, '↻');
  item.title = 'Paper';
  item.abstract = 'Revised abstract';
  column.invalidate([item.id]);
  assert.equal((await read()).textContent, '↻');
});

test('exclusion masks the diagnosis and removing it rechecks the underlying incident', async t => {
  const { column, item, cell, read, row, prefs } = await columnFixture();
  t.after(() => column.unregister());
  item.tag = 'zotseek-exclude';
  assert.equal(cell().textContent, '⊘');
  row.needsRetry = true;
  prefs.set('zotseek.excludeTag', 'skip');
  assert.equal((await read()).dataset.state, 'N7');
  item.tag = 'skip';
  assert.equal(cell().textContent, '⊘');
  row.needsRetry = false;
  prefs.set('zotseek.excludeTag', '');
  assert.equal((await read()).textContent, '✓');
  item.tag = 'zotseek:exclude';
  assert.equal(cell().textContent, '✓');
});

test('the native renderer distinguishes warnings, blank cells and children, and releases every observer', async t => {
  const { column, row, cell, read, item, observers } = await columnFixture();
  t.after(() => column.unregister());
  const check = async (state: string, glyph: string, key: string, changes: Partial<RequestStatus>) => {
    Object.assign(row, changes);
    column.invalidate([item.id]);
    const node = await read();
    assert.equal(node.dataset.state, state);
    assert.equal(node.textContent, glyph);
    assert.equal(node.className, 'cell status');
    assert.equal(node.attributes.role, 'img');
    assert.equal(node.title, 'zotseek-column-' + key);
    assert.equal(node.attributes['aria-label'], node.title);
  };
  await check('N0', '', 'notIndexed', { indexedAt: null, covered: false, searchable: false });
  await check('N1', '⚠︎', 'firstFailed', { needsRetry: true, needsUpdate: true });
  await check('N2', '◌', 'firstIncomplete', { searchable: true });
  await check('N7', '⚠︎', 'updateFailedSearchable', { indexedAt: '2027-01-02', wasTruncated: true });
  await check('N7', '⚠︎', 'updateFailed', { searchable: false });
  await check('N6', '↻', 'updateNeeded', { needsRetry: false });
  await check('N5', '', 'empty', { needsUpdate: false, wasTruncated: false, covered: true });
  await check('UNKNOWN', '', 'unknown', { covered: false });
  const child = cell({ ...item, isRegularItem: () => false });
  assert.equal(child.textContent, '');
  assert.deepEqual(child.attributes, {});
  for (const pref of ['embeddingModel', 'serverModels', 'indexingMode', 'indexNotes', 'excludeTag']) {
    observers.get('zotseek.' + pref)!();
    assert.equal(cell().dataset.state, 'loading');
    await tick();
    assert.equal(cell().dataset.state, 'UNKNOWN');
  }
  await column.unregister();
  assert.equal(observers.size, 0);
});

test('one paint batches status reads and a delayed response cannot undo a clear', async t => {
  const z = installZoteroStub({ 'zotseek.indexStatusColumn.firstShown': true });
  const items = Array.from({length: 201}, (_, n) => ({
    id: n + 1, libraryID: 1, isRegularItem: () => true, key: 'ITEM' + String(n + 1).padStart(4, '0'),
  }));
  z.getMainWindow = () => null;
  z.Items.get = (id: number) => items[id - 1];
  z.Libraries.userLibraryID = 1;
  z.Items.getIDFromLibraryAndKey = (_id: number, key: string) => Number(key.slice(4));
  z.Libraries.get = () => ({ libraryType: 'user' });
  let data!: (row: typeof items[number]) => string;
  z.ItemTreeManager = {
    registerColumn(options: any) { data = options.dataProvider; return NAMESPACED_KEY; },
    unregisterColumn() {},
  };
  const column = new ItemTreeIndexColumn();
  t.after(() => column.unregister());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sizes: number[] = [];
  await column.register({
    async getRequestStatus(_scope: unknown, batch: { itemKey: string }[]) {
      sizes.push(batch.length);
      if (sizes.length === 1) {
        await gate;
        return [{ ...batch[0], indexedAt: '2027-01-02', covered: true, searchable: true }];
      }
      return [];
    },
  } as any);
  items.forEach(data);
  await tick();
  assert.deepEqual(sizes, [200]);
  column.invalidate();
  release();
  await tick();
  assert.ok(items.every(item => data(item) === 'loading'));
  await tick();
  assert.deepEqual(sizes, [200, 200, 1]);
});
