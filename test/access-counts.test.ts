import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getIndexStatistics } from '../src/core/index-statistics';
import { IndexingEngine } from './helpers/v33/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import type { PaperEmbedding } from '../src/core/storage-types';
import { runIndexStatusTool } from '../src/server/http-tools';

const logger = { debug() {}, error() {}, warn() {} };

function passage(libraryKey: string): PaperEmbedding {
  return {
    libraryKey, itemKey: 'SAME0001', modelId: getActiveModelId(), title: 'Paper',
    textSource: 'content', chunkIndex: 0, embedding: [1, 0], contentHash: 'stored',
    indexedAt: libraryKey === 'user' ? '2026-01-01' : '2026-02-01',
  };
}

test('#275 T105–T108: every count rechecks the same parent keys without changing the index', async t => {
  const { store, secondStore, db, zotero: z } = await openTestStore();
  t.after(() => db.close());
  const user = passage('user'), group = { ...passage('group:42'), pageNumber: 8 };
  const model = user.modelId;
  await store.putBatch([user, group, { ...group, chunkIndex: 1 }, { ...group, modelId: 'other' }]);
  const writes = () => db.prepare('SELECT total_changes() AS n').all()[0].n;
  const before = writes();
  z.itemIds.set('1/SAME0001', 1).set('2/SAME0001', 2);
  const library = z.Libraries.get(2);
  let loaded = false;
  library.getDataLoaded = () => loaded;

  async function check(visible: boolean, complete: boolean, reader = store) {
    const parents = visible ? 2 : 1;
    const ui = await getIndexStatistics(async () => reader, logger);
    const stats = await reader.getStats();
    const protocol = await runIndexStatusTool(reader);
    assert.equal(ui.scopeComplete, complete);
    assert.equal('scopeComplete' in stats || 'scopeComplete' in protocol, false);
    assert.deepEqual([ui.indexedPapers, stats.indexedPapers, protocol.indexedPapers], [parents, parents, parents]);
    assert.equal(stats.totalPapers, parents);
    assert.equal(stats.totalChunks, visible ? 4 : 1);
    assert.equal(stats.chunksWithLocation, visible ? 3 : 0);
    assert.equal(stats.lastIndexed?.toISOString().slice(0, 10), visible ? group.indexedAt : user.indexedAt);
    assert.deepEqual(stats.coverage, { covered: parents, total: parents });
    assert.deepEqual(protocol.coverage, stats.coverage);
    assert.deepEqual(await reader.getCoverage(model), stats.coverage);
    assert.equal(await reader.countIndexedItemsWithDocumentText(model), parents);
    for (const partial of [false, true]) {
      const scope = { complete: true };
      assert.equal(await reader.countIndexedItems(model, partial, scope), parents);
      assert.equal(scope.complete, complete);
      assert.equal((await reader.listIndexedIdentities(model, partial)).length, parents);
    }
    assert.equal((await reader.getItemsMissingModel('unused')).length, parents);
    const models = await reader.getPerModelStats();
    assert.equal(models.length, parents);
    assert.deepEqual(models.find(row => row.modelId === model),
      { modelId: model, items: parents, chunks: visible ? 3 : 1, storageBytes: visible ? 36 : 12 });
    assert.equal(writes(), before);
  }

  await check(false, false);  // Library still loading.
  loaded = true;
  await check(true, true);
  z.itemIds.delete('2/SAME0001');
  await check(false, false);  // The key exists in the personal library only.
  z.itemIds.set('2/SAME0001', 3);
  await check(true, true);
  z.Groups.get = () => false;
  await check(false, false);  // Registry still lists the group.
  z.Libraries.getAll = () => [z.Libraries.get(1)];
  await check(false, true);   // Confirmed loss of local access.
  await check(false, true, secondStore());
  assert.equal(await store.getChunkCountByIdentity('group:42', group.itemKey), 3);
});

test('#275 a waiting parent and a trashed parent both leave readiness false', async t => {
  const { db, store, zotero: z } = await openTestStore();
  t.after(() => db.close());
  await store.put(passage('user'));
  const check = async (complete: boolean) => {
    const ui = await getIndexStatistics(async () => store, logger);
    const status = await runIndexStatusTool(store);
    assert.equal(ui.scopeComplete, complete);
    assert.equal(status.ready, false);
    assert.equal(status.lastIndexed, null);
    assert.deepEqual(status.coverage, { covered: 0, total: 0 });
    assert.deepEqual(await store.getPerModelStats(), []);
    const scope = { complete: true };
    assert.equal(await store.countIndexedItems('unused', false, scope), 0);
    assert.equal(scope.complete, true);
    const { missing } = await new IndexingEngine().missingCoverage(store, 'unused', scope);
    assert.equal(missing, 0);
    assert.equal(scope.complete, complete);
  };
  await check(false);
  z.itemIds.set('1/SAME0001', 1);
  const parent = z.Items.get(1);
  z.Items.get = () => ({ ...parent, deleted: true });
  await check(true);
  assert.equal(await store.getChunkCountByIdentity('user', parent.key), 1);
});
