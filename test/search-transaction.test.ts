import { makeDB, sqlite } from './helpers/sqlite-db';
import { installZoteroStub } from './helpers/zotero-stub';
import { barrier } from './helpers/store-shutdown';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { getActiveModelId } from '../src/core/model-registry';
import { VectorStoreSQLite, type PaperEmbedding } from '../src/core/vector-store-sqlite';
import { SearchEngine } from '../src/core/search-engine';
import { HybridSearchEngine } from '../src/core/hybrid-search';
import { createSearchService } from '../src/core/search-service';
import { runSearchTool } from '../src/server/http-tools';

// Different stores share Zotero's connection and generation, but not their caches.
async function fixture(t: TestContext) {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("ATTACH ':memory:' AS zotseek");
  const hooks: { beforeCommit?: () => Promise<void>; beforeText?: () => Promise<void> } = {};
  const dirtyReads: string[] = [];
  let uncommitted = false;
  const driver = makeDB(db, sql => {
    if (uncommitted && /^\s*(SELECT|WITH)\b.*\bzotseek\./is.test(sql)) dirtyReads.push(sql);
  });
  const z = installZoteroStub({ 'zotseek.excludeBooks': false, 'zotseek.simd.enabled': false });
  z.DB = {
    ...driver,
    async executeTransaction(body: () => Promise<void>) {
      try {
        await driver.executeTransaction(async () => {
          await body();
          uncommitted = true;
          await hooks.beforeCommit?.();
        });
      } finally {
        uncommitted = false;
      }
    },
  };
  const items = ['TARGET01', 'SOURCE01', 'GROUP001'].map((key, i) => ({
    key, id: i + 1, libraryID: i === 2 ? 2 : 1, getDisplayTitle: () => key, getField: () => '', getCreators: () => [],
  }));
  const libraries = [{ libraryID: 1, libraryType: 'user' }, { libraryID: 2, libraryType: 'group', groupID: 42 }];
  z.Libraries.userLibraryID = 1;
  z.Libraries.getAll = () => libraries;
  z.Libraries.get = (id: number) => libraries.find(l => l.libraryID === id);
  z.Groups = { get: (id: number) => libraries.find(l => l.groupID === id) };
  z.Items.get = (id: number) => items[id - 1];
  z.Items.getAsync = async (id: number | number[]) => Array.isArray(id) ? id.map(z.Items.get) : z.Items.get(id);
  z.Items.getIDFromLibraryAndKey = (_: number, key: string) => items.find(i => i.key === key)?.id;
  z.Search = class {
    libraryID!: number;
    addCondition() {}
    async search() { return this.libraryID === 2 ? [3] : [1]; }
  };

  class MemoryStore extends VectorStoreSQLite {
    protected override getDbPath() { return ''; } // PRAGMA database_list reports an empty filename.
  }
  class Reader extends MemoryStore {
    override async getChunkTexts(...args: Parameters<VectorStoreSQLite['getChunkTexts']>) {
      await hooks.beforeText?.();
      return super.getChunkTexts(...args);
    }
  }
  const writer = new MemoryStore();
  const reader = new Reader();
  await writer.init();
  await reader.init();
  const modelId = getActiveModelId();
  const engine = new SearchEngine({
    isReady: () => true, init: async () => {},
    async embedQuery(q) {
      return { embedding: q === 'literal' ? [0, 1] : [1, 0], modelId, processingTimeMs: 0 };
    },
  }, reader);
  const api = createSearchService(new HybridSearchEngine(engine), engine);
  // Both vectors rotate together. Similarity to the query changes from 1 to 0,
  // but similarity between the two papers must always be 1.
  function write(revision: 'A' | 'B', libraryID = 1) {
    const records = items.filter(item => item.libraryID === libraryID);
    return writer.putBatch(records.map(({ key }): PaperEmbedding => ({
      libraryKey: libraryID === 2 ? 'group:42' : 'user', itemKey: key, title: key, modelId, indexedAt: '2026-01-01T00:00:00Z',
      textSource: 'content', chunkIndex: 0, contentHash: revision, chunkText: revision,
      pageNumber: revision === 'A' ? 1 : 2, embedding: revision === 'A' ? [1, 0] : [0, 1],
    })), { replaceItems: true });
  }
  async function search() {
    const [hit] = await api.search('query', { minSimilarity: 0, excludeItemIds: [2] });
    return [hit.similarity, hit.chunkText, hit.pageNumber];
  }
  async function hybrid(query: string) {
    const { results } = await runSearchTool({
      query, mode: 'hybrid', library_key: 'user', min_similarity: query === 'literal' ? 0.5 : 0,
    }, api);
    const hit = results.find(r => r.itemKey === 'TARGET01')!;
    return [hit.semanticScore, hit.matchedChunk?.snippet, hit.matchedChunk?.page];
  }
  await write('A');
  return { api, hooks, dirtyReads, search, hybrid, replace: () => write('B'), indexGroup: () => write('A', 2) };
}

test('automatic keyword scope includes a group only after its first indexed item commits', async t => {
  const { api, hooks, dirtyReads, indexGroup } = await fixture(t);
  async function keys(libraryId?: number) {
    const { results } = await api.searchQueries(['query'], { mode: 'keyword', libraryId });
    return results.map(r => r.itemKey).sort();
  }
  assert.deepEqual(await keys(), ['TARGET01']);
  const commit = barrier();
  hooks.beforeCommit = async () => { await commit.wait(); throw Error('forced rollback'); };
  const writing = indexGroup();
  await commit.entered;
  const pending = keys();
  await setImmediate();
  commit.release();
  await assert.rejects(writing, /forced rollback/);
  assert.deepEqual(await pending, ['TARGET01']);
  assert.deepEqual(dirtyReads, []);
  assert.deepEqual(await keys(2), ['GROUP001'], 'explicit scope does not require indexed coverage');
  hooks.beforeCommit = undefined;
  await indexGroup();
  assert.deepEqual(await keys(), ['GROUP001', 'TARGET01']);
});

for (const rollback of [false, true]) {
  test(`searches on a warm cache wait for another store to ${rollback ? 'roll back' : 'commit'}`, async t => {
    const { api, hooks, dirtyReads, search, hybrid, replace } = await fixture(t);
    assert.deepEqual(await search(), [1, 'A', 1]);
    const commit = barrier();
    hooks.beforeCommit = async () => {
      await commit.wait();
      if (rollback) throw Error('forced rollback');
    };
    const writing = replace();
    await commit.entered;
    const reading = Promise.all([
      search(),
      api.findSimilarByIdentity('user', 'SOURCE01', { minSimilarity: 0 }),
      hybrid('query'),
    ]);
    // Let all three requests reach the held transaction without waiting for
    // them from inside the writer. No query may inspect uncommitted chunks.
    await setImmediate();
    commit.release();
    if (rollback) await assert.rejects(writing, /forced rollback/);
    else await writing;
    const [hit, similar, http] = await reading;
    const expected = rollback ? [1, 'A', 1] : [0, 'B', 2];
    assert.deepEqual(hit, expected);
    assert.deepEqual(similar.map(r => [r.itemKey, r.similarity]), [['TARGET01', 1]]);
    assert.deepEqual(http, expected);
    assert.deepEqual(dirtyReads, []);
    assert.deepEqual(await search(), expected);
  });
}

for (const mode of ['semantic', 'hybrid backfill']) {
  test(`${mode} keeps score, snippet and page together across a batch after scoring`, async t => {
    const { hooks, search, hybrid, replace } = await fixture(t);
    // At revision A the literal hit is below threshold, so its score and text
    // come from the separate keyword backfill path.
    const semantic = mode === 'semantic';
    const read = semantic ? search : () => hybrid('literal');
    const before = [semantic ? 1 : 0, 'A', 1], after = [semantic ? 0 : 1, 'B', 2];
    assert.deepEqual(await read(), before);
    const text = barrier();
    hooks.beforeText = text.wait;
    const reading = read();
    await text.entered;
    let committed = false;
    const writing = replace().then(() => { committed = true; });
    await setImmediate();
    const changedBeforeText = committed;
    text.release();
    const [hit] = await Promise.all([reading, writing]);
    // A reader may keep a writer out, or discard a stale score and start again.
    assert.deepEqual(hit, changedBeforeText ? after : before);
    assert.deepEqual(await read(), after);
  });
}

test('a write starting after scoring keeps the pending snippet query out of the transaction', async t => {
  const { hooks, search, replace, dirtyReads } = await fixture(t);
  const text = barrier(), commit = barrier();
  hooks.beforeText = text.wait;
  hooks.beforeCommit = commit.wait;
  const reading = search();
  await text.entered;
  const writing = replace();
  await commit.entered;
  text.release();
  await setImmediate();
  commit.release();
  const [hit] = await Promise.all([reading, writing]);
  assert.deepEqual(dirtyReads, []);
  assert.deepEqual(hit, [0, 'B', 2]);
});

test('cancelling one reader does not interrupt a transaction or another waiting reader', async t => {
  const { api, hooks, search, replace, dirtyReads } = await fixture(t);
  const commit = barrier();
  hooks.beforeCommit = commit.wait;
  const writing = replace();
  await commit.entered;
  const controller = new AbortController();
  const waiting = search();
  const cancelled = api.search('query', { signal: controller.signal }).catch(error => error);
  await setImmediate();
  controller.abort();
  const result = await Promise.race([cancelled, setImmediate()]);
  commit.release();
  await writing;
  assert.deepEqual(await waiting, [0, 'B', 2]);
  assert.equal(result?.name, 'AbortError');
  assert.deepEqual(dirtyReads, []);
});

test('SQLite AND selects a hidden parent and fetches its winning passage after intersection', async t => {
  const { openTestStore } = await import('./helpers/sqlite-db');
  const { db, store, zotero: z } = await openTestStore({ 'zotseek.excludeBooks': false, 'zotseek.simd.enabled': false });
  t.after(() => db.close());
  const items = Array.from({ length: 101 }, (_, offset) => {
    const id = 1 + offset;
    const key = `TEST${String(id).padStart(4, '0')}`;
    return { key, id, libraryID: 1, isRegularItem: () => true,
      getDisplayTitle: () => key, getField: () => '', getCreators: () => [] };
  });
  z.Items.get = (id: number) => items[id - 1];
  z.Items.getAsync = async (id: number | number[]) => Array.isArray(id) ? id.map(z.Items.get) : z.Items.get(id);
  z.Libraries.get = () => ({ libraryType: 'user' });
  z.Search = class { addCondition() {} async search() { return []; } };
  const modelId = getActiveModelId();
  const engine = new SearchEngine({ isReady: () => true, init: async () => {},
    async embedQuery(q) { return { embedding: q === 'a' ? [1, 0, 0] : [0, 1, 0], modelId, processingTimeMs: 0 }; },
  }, store);
  const api = createSearchService(new HybridSearchEngine(engine), engine);
  const rows = items.map(({ key, id }): PaperEmbedding => {
    z.itemIds.set(`1/${key}`, id);
    const [a, b] = id === 101 ? [.5, .8] : id === 1 ? [.89, .31] : [.7, .1];
    return { libraryKey: 'user', itemKey: key, title: key, chunkIndex: 0, textSource: 'content', modelId,
      chunkText: key, pageNumber: id, embedding: [a, b, Math.sqrt(1 - a * a - b * b)],
      indexedAt: '2026-01-01', contentHash: 'first' };
  });
  await store.putBatch(rows);
  for (const mode of ['semantic', 'hybrid'] as const) {
    const { results } = await api.searchQueries(['a', 'b'], { libraryId: 1, mode, finalTopK: 1 });
    assert.deepEqual(results.map(r => [r.itemKey, r.chunkText, r.pageNumber]), [['TEST0101', 'TEST0101', 101]]);
  }
});
