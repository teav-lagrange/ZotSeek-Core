import { installZoteroStub } from './helpers/zotero-stub';
import { installAccessibleItems } from './helpers/accessible-items';
import { database } from './helpers/index-v34';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { countFilters, countRequest, libraryParents, operationParents, selectedParents } from '../src/core/index-counts';
import { identityFromItem } from '../src/core/identity-resolver';
import type { Passage } from '../src/core/index-rows-v34';
import { getScopeV34, VectorStoreV34 } from '../src/core/vector-store-v34';
import { runIndexStatusTool } from '../src/server/http-tools';
import { progressCounts } from '../src/ui/indexing-context';
import { IndexingEngine } from '../src/core/indexing-engine';

const summary: Passage = { sourceType: 'summary', textSource: 'summary', chunkText: 'Summary', embedding: [1, 0] };
const note: Passage = { sourceType: 'note', textSource: 'note', noteKey: 'NOTE0001', chunkText: 'Note', embedding: [0, 1] };

function fixture(t: TestContext) {
  const models = ['server:a', 'server:b'].map(id => ({
    id, label: id, serverModelName: id, baseUrl: 'http://localhost', dimensions: 2, queryPrefix: '', docPrefix: '',
  }));
  const z = installZoteroStub({
    'zotseek.serverModels': JSON.stringify(models), 'zotseek.embeddingModel': models[0].id,
    'zotseek.indexingMode': 'full', 'zotseek.indexScope': 'user', 'zotseek.excludeBooks': true,
  });
  const ids = new Map([['1/SAME0001', 1], ['1/SAME0002', 2], ['1/BOOK0001', 3], ['2/SAME0001', 4]]);
  installAccessibleItems(z, ids);
  const tagged = new Set<number>();
  const items = [1, 2, 3, 4].map(id => ({
    ...z.Items.get(id), itemType: id === 3 ? 'book' : 'journalArticle',
    getTags: () => tagged.has(id) ? [{ tag: 'zotseek-exclude' }] : [],
  }));
  z.Items.get = (id: number) => items.find(i => i.id === id);
  z.Items.getAsync = async (keys: number[]) => keys.map(z.Items.get);
  z.Search = class {
    libraryID = 0;
    excludeBooks = false;
    addCondition(field: string, operator: string, value: string) {
      if (field === 'itemType' && operator === 'isNot' && value === 'book') this.excludeBooks = true;
    }
    async search() {
      return items.filter(i => i.libraryID === this.libraryID && !(this.excludeBooks && i.itemType === 'book'))
        .map(i => i.id);
    }
  };
  const file = database(t);
  const store = new VectorStoreV34(file.open);
  t.after(() => store.shutdown());
  const write = (i: number, success: boolean, chunks: Passage[] = [summary]) =>
    store.write(store.begin(getScopeV34()), [{
      ...identityFromItem(items[i - 1])!, title: 'Identical title', abstract: null, success, chunks,
      ...(success && { indexedAt: '2027-01-02T00:00:00Z', contentHash: 'first' }),
    }]);
  const read = async (selection?: number[]) => {
    const filters = countFilters();
    const scope = getScopeV34();
    const population = selection ? selectedParents(selection.map(i => z.Items.get(i))) : await libraryParents(filters);
    const { counts, targets } = await countRequest(store, scope, population, filters);
    const { total, searchable, covered, pending, ready, scopeComplete, remaining } = counts;
    assert.equal(remaining, targets.length);
    return { total, values: [searchable, covered, pending], ready, scopeComplete, fill: targets.map(i => i.id) };
  };
  return { ...file, z, tagged, ids, store, read, write };
}

test('#198 T114–T115: a successful retry on one of two same-title items leaves the other incident open', async t => {
  const { read, write, store, z, tagged } = fixture(t);
  await write(1, false);
  assert.deepEqual(await read(), { total: 2, values: [1, 0, 1], ready: true, scopeComplete: true, fill: [1] });
  const status = await runIndexStatusTool(store);
  assert.equal(status.ready, false);
  assert.deepEqual(status.coverage, { total: 1, covered: 0 });
  assert.equal('searchable' in status, false);
  await write(2, false);
  await write(1, false);
  assert.deepEqual(await read([1, 2, 1]), { total: 2, values: [2, 0, 2], ready: true, scopeComplete: true, fill: [1, 2] });
  assert.deepEqual(await write(1, true), ['success']);
  assert.deepEqual((await read([1])).values, [1, 1, 0]);
  assert.deepEqual(await read(), { total: 2, values: [2, 1, 1], ready: true, scopeComplete: true, fill: [2] });
  assert.equal((await runIndexStatusTool(store)).ready, true);
  tagged.add(2);
  assert.deepEqual((await read()).fill, []);
  assert.deepEqual((await read()).values, [2, 1, 1]);
  z.prefs.set('zotseek.embeddingModel', 'server:b');
  assert.deepEqual(await read(), { total: 2, values: [0, 0, 0], ready: false, scopeComplete: true, fill: [1] });
  z.prefs.set('zotseek.embeddingModel', 'server:a');
  await store.reconnect();
  assert.deepEqual((await read()).values, [2, 1, 1]);
});

test('T105–T108 and T116: scope, book filter and temporary access determine which parents count', async t => {
  const { z, store, read, ids, write } = fixture(t);
  await write(3, false);
  await write(4, true);
  assert.equal((await read()).total, 2);
  assert.deepEqual((await read([1, 1, 3, 4])).values, [1, 1, 0]);
  z.prefs.set('zotseek.indexScope', 'all');
  const group = z.Libraries.get(2);
  group.getDataLoaded = () => false;
  assert.deepEqual(await read(), { total: 2, values: [0, 0, 0], ready: false, scopeComplete: false, fill: [] });
  group.getDataLoaded = () => true;
  assert.deepEqual(await read(), { total: 3, values: [1, 1, 0], ready: true, scopeComplete: true, fill: [] });
  const filters = countFilters();
  z.prefs.set('zotseek.excludeBooks', false);
  const frozen = await countRequest(store, getScopeV34(), await libraryParents(filters), filters);
  assert.equal(frozen.counts.total, 3);
  assert.deepEqual(await read(), { total: 4, values: [2, 1, 1], ready: true, scopeComplete: true, fill: [3] });
  ids.delete('2/SAME0001');
  assert.equal((await read()).scopeComplete, false);
  z.Groups.get = () => false;
  z.Libraries.getAll = () => [z.Libraries.get(1)];
  assert.deepEqual(await read(), { total: 3, values: [1, 0, 1], ready: true, scopeComplete: true, fill: [3] });
  z.Libraries.getAll = () => { throw Error('loading'); };
  assert.deepEqual(await read(), { total: 3, values: [1, 0, 1], ready: true, scopeComplete: false, fill: [3] });
});

test('N5, UNKNOWN and disabled notes remain distinct from N0 and the legacy readiness flag', async t => {
  const { read, write, z, store } = fixture(t);
  await write(1, true, []);
  const empty = { total: 1, values: [0, 1, 0], ready: false, scopeComplete: true, fill: [] };
  assert.deepEqual(await read([1]), empty);
  assert.equal((await runIndexStatusTool(store)).ready, true);
  await store.reconnect();
  assert.deepEqual(await read([1]), { ...empty, values: [0, 0, 0], fill: [1] });
  assert.deepEqual(await read([2]), { ...empty, values: [0, 0, 0] });
  z.prefs.set('zotseek.indexNotes', true);
  await write(2, true, [note]);
  assert.deepEqual((await read([2])).values, [1, 1, 0]);
  z.prefs.set('zotseek.indexNotes', false);
  assert.deepEqual((await read([2])).values, [0, 0, 0]);
  z.prefs.set('zotseek.indexNotes', true);
  await store.notify({ libraryKey: 'user', itemKey: 'SAME0002' }, 'note');
  assert.deepEqual(await read([2]), { ...empty, values: [1, 0, 0], ready: true, fill: [2] });
});

test('T107: an unmatched library key affects the whole library, outside a targeted selection', async t => {
  const { z, store, ids, write } = fixture(t);
  await write(1, true);
  await write(2, false);
  ids.delete('1/SAME0002');
  z.prefs.set('zotseek.indexScope', 'all');
  const scope = { type: 'library' as const, libraryId: 1 };
  const request = getScopeV34();
  const items = [z.Items.get(1), z.Items.get(1)];
  const filters = countFilters(scope);
  assert.equal(filters.allLibraries, false);
  const all = await countRequest(store, request, operationParents(items, scope), filters);
  assert.equal(all.counts.scopeComplete, false);
  assert.equal(all.counts.total, 1);
  const selection = operationParents(items);
  const targeted = await countRequest(store, request, selection, filters);
  assert.deepEqual(targeted.counts, { ...all.counts, scopeComplete: true });
  const log = { info() {}, warn() {}, debug() {}, error() {} };
  const report = await progressCounts(store, request, selection, filters, log);
  assert.deepEqual(report.counts, targeted.counts);
  await store.shutdown();
  const failure = await progressCounts(store, request, selection, filters, log);
  assert.equal(failure.counts, undefined);
  assert.match(failure.text, /counts-unavailable/);
});

test('preferences recount after the writer and queued cleanup, and stop on pane closure', async () => {
  const engine = new IndexingEngine();
  const events: string[] = [];
  engine.setIdleListener(async () => {
    events.push(engine.busy ? 'busy' : 'idle');
  });
  await engine.run(async () => {
    await engine.cleanup(async () => { events.push('cleanup'); });
    events.push('commit');
  });
  assert.deepEqual(events, ['commit', 'cleanup', 'idle']);
  await assert.rejects(engine.run(async () => { throw Error('interrupted'); }), /interrupted/);
  assert.equal(events.length, 4, 'partial work is visible after an interrupted pass');
  engine.setIdleListener();
  await engine.run(async () => {});
  assert.equal(events.length, 4);
});
