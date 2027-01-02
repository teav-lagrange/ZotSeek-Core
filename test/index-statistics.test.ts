import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIndexStatusTool } from '../src/server/http-tools';
import { addServerModel, getActiveModelId, sanitizeServerModelId, setActiveModelId } from '../src/core/model-registry';
import { SCHEMA_VERSION } from '../src/core/vector-store-sqlite';
import type { PaperEmbedding } from '../src/core/storage-types';
import { formatDuration, getIndexStatistics } from '../src/core/index-statistics';

const logger = { debug() {}, error() {}, warn() {} };

test('statistics read scalar metadata, including legacy modes and numeric durations', async () => {
  const { store, zotero } = await openTestStore();
  zotero.itemIds.set('1/TEST0001', 1);
  await store.put(passage('TEST0001'));
  assert.equal(await store.getMetadata('missing'), undefined);
  for (const [mode, label] of [['hybrid', 'Full Paper'], ['fulltext', 'Full Paper'],
    ['full', 'Full Paper'], ['abstract', 'Abstract Only'], ['custom', 'custom']]) {
    await store.setMetadata('indexingMode', mode);
    await store.setMetadata('lastIndexDurationMs', '61234');
    const stats = await getIndexStatistics(async () => store, logger);
    assert.equal(stats.indexedWithMode, label);
    assert.equal(stats.lastIndexDuration, '1m 1s');
    assert.equal(stats.indexedPapers, 1);
  }
  await store.setMetadata('lastIndexDurationMs', '0');
  assert.equal((await getIndexStatistics(async () => store, logger)).lastIndexDuration, '0ms');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(formatDuration(3660000), '1h 1m');
});

test('missing metadata does not hide the rest of the statistics', async () => {
  const { store, zotero } = await openTestStore();
  zotero.itemIds.set('1/TEST0001', 1);
  await store.put(passage('TEST0001'));
  const stats = await getIndexStatistics(async () => ({
    getStats: () => store.getStats(),
    getDatabasePath: () => store.getDatabasePath(),
    async getMetadata(key) {
      if (key === 'indexingMode') throw new Error('unavailable');
      return '1250';
    },
  }), logger);
  assert.equal(stats.indexedWithMode, undefined);
  assert.equal(stats.lastIndexDuration, '1.3s');
  assert.notEqual(stats.lastIndexed, 'Never');
});

test('an absent store and a failed store retain distinct public summaries', async () => {
  const absent = await getIndexStatistics(async () => null, logger);
  assert.equal(absent.modelId, 'none');
  assert.equal(absent.storageSize, '0 KB');
  const failed = await getIndexStatistics(async () => { throw new Error('unavailable'); }, logger);
  assert.equal(failed.modelId, 'Error');
  assert.equal(failed.indexedPapers, 0);
});

function passage(itemKey: string, modelId = getActiveModelId(), chunkIndex = 0): PaperEmbedding {
  return {
    libraryKey: 'user', itemKey, modelId, chunkIndex, textSource: 'abstract',
    title: 'Paper', indexedAt: '2026-01-02T00:00:00.000Z', contentHash:'hash', embedding:[1,0,0],
  };
}

test('live papers, passages and coverage use one snapshot across models and ignore orphans', async () => {
  const reads: string[] = [];
  const { store, zotero } = await openTestStore({}, sql => { reads.push(sql); });
  zotero.itemIds.set('1/AAAA1111', 1).set('2/AAAA1111', 2);
  await store.put({ ...passage('AAAA1111'), libraryKey:'orphan', pageNumber:4, indexedAt:'2026-02-01' });
  assert.equal((await store.getStats()).totalPapers,0);
  await store.put(passage('AAAA1111','m'));
  const first = await store.getStats();
  assert.deepEqual([first.totalPapers, first.indexedPapers, first.totalChunks], [1,1,1]);
  await store.putBatch([
    { ...passage('AAAA1111','m',1), pageNumber:2 },
    passage('AAAA1111'), { ...passage('AAAA1111'), libraryKey:'group:42' },
  ]);
  reads.length = 0;
  const stats = await store.getStats();
  assert.equal(reads.length,1);
  assert.deepEqual([stats.totalPapers,stats.indexedPapers,stats.totalChunks,stats.avgChunksPerPaper], [2,2,4,2]);
  assert.deepEqual([stats.chunksWithLocation,stats.locationCoveragePercent], [1,25]);
  assert.equal(stats.lastIndexed?.toISOString(),'2026-01-02T00:00:00.000Z');
  assert.deepEqual(stats.coverage, {covered:2,total:2});
  await store.deleteChunksForItem('group:42','AAAA1111');
  const remaining = await store.getStats();
  assert.deepEqual([remaining.totalPapers, remaining.indexedPapers, remaining.totalChunks], [2,1,3]);
  assert.deepEqual(remaining.coverage, await store.getCoverage(getActiveModelId()));
});

test('semantic readiness follows active-model coverage from empty through partial to full and back', async () => {
  const { store, zotero } = await openTestStore();
  zotero.itemIds.set('1/AAAA1111', 1).set('1/BBBB2222', 2);
  const first = getActiveModelId(), second = 'multilingual-e5-base';
  let loaded = true;
  zotero.ZotSeek = { api: { isReady: () => loaded } };
  const check = async (covered: number, total: number) => {
    const status = await runIndexStatusTool(store);
    assert.equal(status.activeModel, getActiveModelId());
    assert.equal(status.modelId, status.activeModel);
    assert.deepEqual(status.coverage, { covered, total });
    assert.equal(status.ready, covered > 0);
    assert.equal(status.modelLoaded, loaded);
    assert.deepEqual(status.coverage, await store.getCoverage(status.activeModel));
  };
  await check(0,0);
  await store.putBatch([passage('AAAA1111'),passage('BBBB2222')]);
  await check(2,2);
  setActiveModelId(second);
  await check(0,2);
  assert.equal((await runIndexStatusTool(store)).indexedPapers,2);
  loaded = false;
  await store.putBatch([passage('AAAA1111')], {skipItemModelsFor:new Set(['user|AAAA1111'])});
  await check(0,2);
  await store.put(passage('AAAA1111'));
  await check(1,2);
  await store.put(passage('BBBB2222'));
  await check(2,2);
  await store.deleteModelEmbeddings(second);
  await check(0,2);
  setActiveModelId(first);
  await check(2,2);
});

test('registering a colliding model keeps the original vectors reachable by their existing ID', async () => {
  const { store, zotero } = await openTestStore();
  zotero.itemIds.set('1/AAAA1111', 1);
  const register = (name: string) => addServerModel({
    id:sanitizeServerModelId(name), baseUrl:'http://127.0.0.1:1234', serverModelName:name,
    dimensions:3, label:name, queryPrefix:'', docPrefix:'',
  });
  register('fixture/model');
  setActiveModelId('server:fixture-model');
  await store.put(passage('AAAA1111'));
  register('fixture-model');
  assert.deepEqual((await store.getItemChunksByIdentity('user','AAAA1111'))[0].embedding,[1,0,0]);
  setActiveModelId('server:fixture-model-2');
  assert.equal((await runIndexStatusTool(store)).ready,false);
  assert.deepEqual(await store.getItemChunksByIdentity('user','AAAA1111'),[]);
  setActiveModelId('server:fixture-model');
  assert.equal((await runIndexStatusTool(store)).ready,true);
});

test('a failed SQL read rejects instead of reporting an empty index', async () => {
  const { store, db } = await openTestStore();
  db.exec('DROP TABLE zotseek.chunks');
  await assert.rejects(store.getStats(), /no such table/);
  await assert.rejects(runIndexStatusTool(store), /no such table/);
});

test('clearing an index removes run metadata in the same transaction and preserves schema history', async () => {
  const { store, db, zotero } = await openTestStore();
  zotero.itemIds.set('1/TEST0001', 1);
  await store.put(passage('TEST0001'));
  assert.equal(await store.getMetadata('schema_version'), SCHEMA_VERSION);
  await store.setMetadata('v8_migration_matched', '19');
  await store.setMetadata('indexingMode', 'full');
  await store.setMetadata('lastIndexDurationMs', '61234');
  db.exec(`CREATE TRIGGER zotseek.keep_metadata BEFORE DELETE ON metadata
    BEGIN SELECT RAISE(ABORT, 'metadata blocked'); END`);
  await assert.rejects(store.clear(), /metadata blocked/);
  assert.equal((await store.getStats()).indexedPapers, 1);
  assert.equal(await store.getMetadata('indexingMode'), 'full');
  db.exec('DROP TRIGGER zotseek.keep_metadata');
  await store.clear();
  const stats = await getIndexStatistics(async () => store, logger);
  assert.equal(stats.indexedPapers, 0);
  assert.equal(stats.indexedWithMode, undefined);
  assert.equal(stats.lastIndexDuration, undefined);
  assert.equal(await store.getMetadata('schema_version'), SCHEMA_VERSION);
  assert.equal(await store.getMetadata('v8_migration_matched'), 19);
});

test('a previously emptied index hides stale run details without changing its metadata', async () => {
  const { store } = await openTestStore();
  await store.setMetadata('indexingMode', 'full');
  await store.setMetadata('lastIndexDurationMs', '61234');
  const stats = await getIndexStatistics(async () => store, logger);
  assert.equal(stats.lastIndexed, 'Never');
  assert.equal(stats.indexedWithMode, undefined);
  assert.equal(stats.lastIndexDuration, undefined);
  assert.equal(await store.getMetadata('indexingMode'), 'full');
});
