// #223 · Freeze the alpha-9 v33 observations while #231 introduces versioned counts.
import { openTestStore } from './helpers/sqlite-db';
import { profile } from './helpers/profile-v34';
import { installZoteroStub } from './helpers/zotero-stub';
import { getScopeV34, getVectorStore } from '../src/core/storage-factory';
import assert from 'node:assert/strict';
import { installAccessibleItems } from './helpers/accessible-items';
import { test, type TestContext } from 'node:test';
import { getActiveModelId, setActiveModelId } from '../src/core/model-registry';
import { SearchEngine } from '../src/core/search-engine';
import type { PaperEmbedding } from '../src/core/storage-types';
import { runIndexStatusTool } from '../src/server/http-tools';
import { handleMcpRequest } from '../src/server/mcp-endpoint';
import { handleStatsRequest } from '../src/server/rest-endpoints';

function summary(itemKey: string): PaperEmbedding {
  return {
    libraryKey: 'user', itemKey, modelId: getActiveModelId(), title: 'Bee survey',
    textSource: 'summary', chunkIndex: 0, chunkText: itemKey, embedding: [1, 0],
    contentHash: itemKey, indexedAt: '2027-01-02T00:00:00Z',
  };
}

async function setup(t: TestContext) {
  const { db, store, zotero } = await openTestStore({ 'zotseek.excludeBooks': false });
  t.after(() => db.close());
  const engine = new SearchEngine(undefined, store);
  const hits = async () => (await engine.search('Bees', { queryEmbedding: new Float32Array([1, 0]) }))
    .map(hit => hit.itemKey).sort();
  zotero.itemIds.set('1/ITEM0001', 1);
  zotero.itemIds.set('1/ITEM0002', 2);
  // Seed the result of a missing PDF on first coverage as observed in #219.
  const partial = async (...keys: string[]) => {
    await store.putBatch(keys.map(summary), { skipItemModelsFor: new Set(keys.map(key => 'user|' + key)) });
  };
  return { db, store, hits, partial };
}

test('v33 can return an N2 summary while the active model reports no coverage', async t => {
  const { store, hits, partial } = await setup(t);
  await partial('ITEM0001');
  assert.deepEqual(await hits(), ['ITEM0001']);
  const stats = await store.getStats();
  assert.equal(stats.indexedPapers, 1);
  assert.deepEqual(stats.coverage, { covered: 0, total: 1 });
  assert.equal((await runIndexStatusTool(store)).ready, false);
  assert.equal(await store.countIndexedItemsWithDocumentText(stats.activeModel), 0);
});

test('v33 T113: a marker without passages reports ready even with no semantic hit', async t => {
  const { db, store, hits } = await setup(t);
  await store.put(summary('ITEM0001'));
  // Storage loss before the first search leaves no evidence of a verified empty read.
  db.exec('DELETE FROM zotseek.chunks');
  assert.deepEqual(await hits(), []);
  const status = await runIndexStatusTool(store);
  assert.deepEqual(status.coverage, { covered: 1, total: 1 });
  assert.deepEqual([status.indexedPapers, status.totalChunks, status.ready], [0, 0, true]);
  assert.deepEqual(await store.getItemsMissingModel(status.activeModel), []);
});

test('v33 T114–T115: one same-title parent recovers while both stay searchable', async t => {
  const { store, hits, partial } = await setup(t);
  const keys = ['ITEM0001', 'ITEM0002'];
  await partial(...keys);
  assert.deepEqual(await hits(), keys);
  assert.deepEqual((await store.getStats()).coverage, { covered: 0, total: 2 });
  const first = summary(keys[0]);
  await store.putBatch([first, { ...first, textSource: 'content', chunkIndex: 1, chunkText: 'PDF' }]);
  assert.deepEqual(await hits(), keys);
  const status = await runIndexStatusTool(store);
  assert.deepEqual(status.coverage, { covered: 1, total: 2 });
  assert.deepEqual([status.indexedPapers, status.totalChunks, status.ready], [2, 3, true]);
  assert.deepEqual(await store.getItemsMissingModel(first.modelId), [{ libraryKey: 'user', itemKey: keys[1] }]);
  setActiveModelId('multilingual-e5-base');
  assert.deepEqual(await hits(), []);
  const other = await runIndexStatusTool(store);
  assert.deepEqual(other.coverage, { covered: 0, total: 2 });
  assert.deepEqual([other.indexedPapers, other.totalChunks, other.ready], [2, 3, false]);
});

test('REST and MCP keep the existing status contract with the active v34 file', async t => {
  const { dir } = profile(t);
  const z = installZoteroStub();
  z.DataDirectory = { dir };
  z.Utilities = { randomString: () => 'unique' };
  installAccessibleItems(z, new Map([['1/ITEM0001', 1]]));
  const store = getVectorStore();
  t.after(() => store.shutdown());
  const scope = getScopeV34();
  const pass = store.v34!.begin(scope);
  const first = { libraryKey: 'user', itemKey: 'ITEM0001', title: 'Bee survey', abstract: null,
    chunks: [{ sourceType: 'summary' as const, textSource: 'summary' as const, chunkText: 'Bees',
      embedding: new Array(scope.dimensions).fill(1) }] };
  const compare = async (ready: boolean) => {
    const expected = JSON.parse(JSON.stringify(await runIndexStatusTool(store)));
    assert.equal(expected.ready, ready);
    const [rest, , body] = await handleStatsRequest({ method: 'GET' });
    assert.equal(rest, 200);
    assert.deepEqual(JSON.parse(body), expected);
    const [mcp, , reply] = await handleMcpRequest({
      method: 'POST', data: { jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'index_status' } },
    });
    assert.equal(mcp, 200);
    assert.deepEqual(JSON.parse(JSON.parse(reply).result.content[0].text), expected);
  };
  await store.v34!.write(pass, [{ ...first, success: false }]);
  await compare(false);
  await store.v34!.write(pass, [{ ...first, success: true, indexedAt: new Date().toISOString(), contentHash: 'first' }]);
  await compare(true);
  await store.shutdown();
});
