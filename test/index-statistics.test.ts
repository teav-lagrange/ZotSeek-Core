import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration, getIndexStatistics } from '../src/core/index-statistics';

const logger = { debug() {}, error() {}, warn() {} };

test('statistics read scalar metadata, including legacy modes and numeric durations', async () => {
  const { store, zotero } = await openTestStore();
  const original = zotero.DB.queryAsync;
  zotero.DB.queryAsync = async (sql: string, ...args: any[]) => {
    if (/SELECT value FROM zotseek\.metadata/i.test(sql)) return [{}];
    return original(sql, ...args);
  };
  assert.equal(await store.getMetadata('missing'), undefined);
  for (const [mode, label] of [['hybrid', 'Full Paper'], ['fulltext', 'Full Paper'],
    ['full', 'Full Paper'], ['abstract', 'Abstract Only'], ['custom', 'custom']]) {
    await store.setMetadata('indexingMode', mode);
    await store.setMetadata('lastIndexDurationMs', '61234');
    const stats = await getIndexStatistics(async () => store, logger);
    assert.equal(stats.indexedWithMode, label);
    assert.equal(stats.lastIndexDuration, '1m 1s');
    assert.equal(stats.indexedPapers, 0);
  }
  await store.setMetadata('lastIndexDurationMs', '0');
  assert.equal((await getIndexStatistics(async () => store, logger)).lastIndexDuration, '0ms');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(formatDuration(3660000), '1h 1m');
});

test('missing metadata does not hide the rest of the statistics', async () => {
  const { store } = await openTestStore();
  store.getMetadata = async key => {
    if (key === 'indexingMode') throw new Error('unavailable');
    return '1250';
  };
  const stats = await getIndexStatistics(async () => store, logger);
  assert.equal(stats.indexedWithMode, undefined);
  assert.equal(stats.lastIndexDuration, '1.3s');
  assert.equal(stats.lastIndexed, 'Never');
});

test('an absent store and a failed store retain distinct public summaries', async () => {
  const absent = await getIndexStatistics(async () => null, logger);
  assert.equal(absent.modelId, 'none');
  assert.equal(absent.storageSize, '0 KB');
  const failed = await getIndexStatistics(async () => { throw new Error('unavailable'); }, logger);
  assert.equal(failed.modelId, 'Error');
  assert.equal(failed.indexedPapers, 0);
});
