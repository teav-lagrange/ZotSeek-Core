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
import { ItemTreeIndexColumn } from '../src/ui/item-tree-column';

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

async function columnFixture() {
  const z = installZoteroStub({ 'zotseek.indexStatusColumn.firstShown': true });
  const item = {
    id: 1, key: 'TEST0001', libraryID: 1, dateModified: '2026-03-16 10:00:00',
    tag: '', getTags() { return [{ tag: this.tag }]; },
  };
  z.getMainWindow = () => null;
  z.Items.get = () => item;
  z.Libraries.get = () => ({ libraryType: 'user' });
  let glyph!: (row: typeof item) => string;
  z.ItemTreeManager = {
    registerColumn(options: any) { glyph = options.dataProvider; return NAMESPACED_KEY; },
    unregisterColumn() {},
  };
  const column = new ItemTreeIndexColumn();
  await column.register({
    getIndexStatusByIdentity: async () => new Map([
      ['user|' + item.key, { indexedAt: '2026-03-16T11:00:00.000Z', wasTruncated: false }],
    ]),
  } as any);
  glyph(item);
  await new Promise(resolve => setImmediate(resolve));
  return { column, item, glyph, prefs: z.prefs };
}

test('the column compares SQL and ISO timestamps as UTC instants', async t => {
  const { column, item, glyph } = await columnFixture();
  t.after(() => column.unregister());
  for (const [modified, expected] of [
    ['2026-03-16 10:59:59', '✓'], ['2026-03-16 11:00:00', '✓'],
    ['2026-03-16 11:00:01', '↻'], ['2026-03-16T11:00:00Z', '✓'],
    ['2026-03-16T13:00:00+02:00', '✓'], ['2026-03-16T11:00:00.001Z', '↻'],
    ['2026-03-17 01:00:00', '↻'], ['invalid', '✓'],
  ]) {
    item.dateModified = modified;
    assert.equal(glyph(item), expected, modified);
  }
});

test('the configured exclusion overrides coverage and disabling it restores the existing status', async t => {
  const { column, item, glyph, prefs } = await columnFixture();
  t.after(() => column.unregister());
  item.tag = 'zotseek-exclude';
  assert.equal(glyph(item), '⊘');
  prefs.set('zotseek.excludeTag', 'skip');
  assert.equal(glyph(item), '✓');
  item.tag = 'skip';
  assert.equal(glyph(item), '⊘');
  prefs.set('zotseek.excludeTag', '');
  assert.equal(glyph(item), '✓');
  item.tag = 'zotseek:exclude';
  assert.equal(glyph(item), '✓');
});

test('one paint batches status reads and a delayed response cannot undo a clear', async t => {
  const z = installZoteroStub({ 'zotseek.indexStatusColumn.firstShown': true });
  const items = Array.from({length: 201}, (_, n) => ({
    id: n + 1, libraryID: 1, key: 'ITEM' + String(n + 1).padStart(4, '0'),
  }));
  z.getMainWindow = () => null;
  z.Items.get = (id: number) => items[id - 1];
  z.Libraries.get = () => ({ libraryType: 'user' });
  let glyph!: (row: typeof items[number]) => string;
  z.ItemTreeManager = {
    registerColumn(options: any) { glyph = options.dataProvider; return NAMESPACED_KEY; },
    unregisterColumn() {},
  };
  const column = new ItemTreeIndexColumn();
  t.after(() => column.unregister());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sizes: number[] = [];
  await column.register({
    async getIndexStatusByIdentity(batch: { itemKey: string }[]) {
      sizes.push(batch.length);
      if (sizes.length === 1) {
        await gate;
        return new Map([['user|ITEM0001', { wasTruncated: false }]]);
      }
      return new Map();
    },
  } as any);
  items.forEach(glyph);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sizes, [200]);
  column.invalidate();
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(items.every(item => glyph(item) === ''));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sizes, [200, 200, 1]);
});
