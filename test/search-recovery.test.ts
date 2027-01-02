import { installZoteroStub } from './helpers/zotero-stub';
import { installAccessibleItems } from './helpers/accessible-items';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { EmbeddingCache } from '../src/core/embedding-cache';
import { getActiveModelId } from '../src/core/model-registry';
import { IndexChangedError, indexGeneration, pauseWrites, withIndexWrite } from '../src/core/index-revision';
import { SearchEngine } from '../src/core/search-engine';
import { HybridSearchEngine } from '../src/core/hybrid-search';
import { createSearchService } from '../src/core/search-service';
import { withConsistentSearch } from '../src/core/search-recovery';
import type { IVectorStore } from '../src/core/storage-factory';

function fixture(invalidations: number, beforeEmbedding?: () => Promise<void>) {
  const z = installZoteroStub({ 'zotseek.excludeBooks': false, 'zotseek.simd.enabled': false });
  const item = {
    id: 1, libraryID: 1, key: 'TARGET01', isRegularItem: () => true,
    getDisplayTitle: () => 'atlas', getCreators: () => [], getField: () => '',
  };
  installAccessibleItems(z, new Map([['1/' + item.key, item.id]]));
  z.Items.get = () => item;
  z.Items.getAsync = async (id: number | number[]) => Array.isArray(id) ? [item] : item;
  z.Search = class { addCondition() {} async search() { return [1]; } };
  const index = indexGeneration();
  const modelId = getActiveModelId();
  const counts = { loads: 0, inference: 0, feedback: 0 };
  const cache = new EmbeddingCache(async () => {
    const revision = index.value;
    if (++counts.loads <= invalidations) cache.invalidate();
    return [{
      itemPk: 1, itemId: 1, libraryKey: 'user', itemKey: item.key, title: 'atlas',
      embedding: new Float32Array(revision === invalidations ? [1, 0] : [0, 1]),
      modelId, chunkIndex: 0, pageNumber: revision + 1, textSource: 'content' as const,
    }];
  }, () => {}, index);
  const store = {
    getAllCached: (_: number, modelId: string, generation: number) => cache.get({ modelId }, generation),
    getChunkTexts: async () => new Map([['1:0', 'revision ' + index.value]]),
  } as unknown as IVectorStore;
  const engine = new SearchEngine({
    isReady: () => true, init: async () => {},
    async embedQuery() {
      counts.inference++;
      await beforeEmbedding?.();
      return { embedding: [1, 0], modelId, processingTimeMs: 0 };
    },
  }, store);
  const api = createSearchService(new HybridSearchEngine(engine), engine);
  const search = (mode: 'semantic' | 'hybrid' | 'keyword') => api.searchQueries(['atlas'], {
    mode, libraryId: 1, onRetry: () => { counts.feedback++; },
  });
  return { search, counts };
}

for (const mode of ['semantic', 'hybrid'] as const) {
  test(mode + ' retries zero, one or two interrupted loads without repeating inference', async () => {
    for (const n of [0, 1, 2]) {
      const { search, counts } = fixture(n);
      const { results: [hit] } = await search(mode);
      assert.deepEqual([hit.semanticScore, hit.chunkText, hit.pageNumber], [1, 'revision ' + n, n + 1]);
      assert.deepEqual(counts, { loads: n + 1, inference: 1, feedback: n ? 1 : 0 });
      await search(mode);
      assert.equal(counts.loads, n + 1);
      assert.equal(counts.inference, 2);
    }
  });
}

test('keyword control needs no vectors and does not wait behind a batch', async () => {
  const { search, counts } = fixture(2);
  await withIndexWrite(indexGeneration(), async () => {
    const { results } = await search('keyword');
    assert.deepEqual(results.map(hit => hit.itemId), [1]);
    assert.deepEqual(counts, { loads: 0, inference: 0, feedback: 0 });
  });
});

test('cold inference neither queues writers nor spends the retry budget', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { search, counts } = fixture(0, () => new Promise(resolve => setTimeout(resolve, 3000)));
  const index = indexGeneration();
  const write = withIndexWrite(index, async () => {});
  const result = search('semantic');
  await write;
  await setImmediate();
  assert.equal(index.pause, undefined);
  await withIndexWrite(index, async () => {});
  t.mock.timers.tick(3000);
  assert.equal((await result).results.length, 1);
  assert.deepEqual(counts, { loads: 1, inference: 1, feedback: 0 });
});

test('a late conflict restarts every input box, even one that already finished', async () => {
  installZoteroStub();
  const index = indexGeneration();
  const seen: string[] = [];
  const search = async (q: string) => {
    seen.push(q + index.value);
    if (q === 'b' && !index.value) index.value++;
    return [];
  };
  const api = createSearchService({ search, smartSearch: search });
  await api.searchQueries(['a', 'b']);
  assert.deepEqual(seen, ['a0', 'b0', 'a1', 'b1']);
});

test('a queued writer gets the next turn even when both retrying readers are slow', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  installZoteroStub();
  const index = indexGeneration();
  const first = pauseWrites(index);
  t.mock.timers.tick(150);
  const second = pauseWrites(index);
  let progress = false;
  const writer = withIndexWrite(index, async () => { progress = true; });
  assert.throws(() => pauseWrites(index), IndexChangedError);
  t.mock.timers.tick(49);
  await setImmediate();
  assert.equal(progress, false);
  t.mock.timers.tick(1);
  await writer;
  assert.equal(progress, true);
  first();
  second();
  assert.equal(index.pause, undefined);
});

test('the recovery deadline also bounds a suspended retry and releases the writer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  installZoteroStub();
  let calls = 0;
  let finish!: () => void;
  const read = withConsistentSearch({}, async () => {
    if (++calls === 1) throw new IndexChangedError();
    await new Promise<void>(resolve => { finish = resolve; });
  });
  await setImmediate();
  assert.equal(calls, 2);
  const writer = withIndexWrite(indexGeneration(), async () => {});
  t.mock.timers.tick(2000);
  await assert.rejects(read, { name: 'SearchBusyError' });
  await writer;
  finish();
  await setImmediate();
  assert.equal(calls, 2);
});

test('aborting in feedback prevents a second attempt, other failures are never retried', async () => {
  installZoteroStub();
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(withConsistentSearch({
    signal: controller.signal, onRetry: () => controller.abort(),
  }, async () => { calls++; throw new IndexChangedError(); }), { name: 'AbortError' });
  await assert.rejects(withConsistentSearch({}, async () => {
    calls++;
    throw new Error('SQLite failed');
  }), /SQLite failed/);
  assert.equal(calls, 2);
});
