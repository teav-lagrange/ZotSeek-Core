import { installZoteroStub } from './helpers/zotero-stub';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine } from '../src/core/indexing-engine';
import { embeddingPipeline } from '../src/core/embedding-pipeline';
import { textExtractor } from '../src/core/text-extractor';
import { getActiveModelId } from '../src/core/model-registry';
import type { IVectorStore, PaperEmbedding } from '../src/core/storage-factory';

function fixture(t: TestContext, n = 1) {
  const z = installZoteroStub();
  const items = Array.from({ length: n }, (_, i) => ({
    id: i + 1, key: 'TEST' + String(i).padStart(4, '0'), libraryID: 1, deleted: false,
    isAttachment: () => false, isNote: () => false,
  }));
  z.Libraries.get = () => ({ libraryType: 'user' });
  z.Items.get = (id: number) => items[id - 1];
  z.Items.getAsync = async (ids: number[]) => ids.map(z.Items.get);
  const model = getActiveModelId();
  const engine = new IndexingEngine();
  const writes: PaperEmbedding[][] = [];
  const invalidated: number[][] = [];
  const store = {
    async isIndexedByIdentity() { return false; },
    async getIndexedKeys() { return new Set(); },
    async needsReindexByIdentity() { return true; },
    async getChunkTextEmbeddings() { return new Map(); },
    async putBatch(rows: PaperEmbedding[], opts: any) {
      assert.equal(opts.replaceItems, true);
      writes.push(rows);
    },
  } as unknown as IVectorStore;
  const extract = async (batch: typeof items) => batch.map(item => ({
    itemId: item.id, itemKey: item.key, libraryId: 1, contentHash: 'hash', title: item.key,
    chunks: [{ index: 0, text: 'passage', type: 'summary' }],
  }));
  t.mock.method(textExtractor, 'extractChunksFromItems', extract);
  t.mock.method(embeddingPipeline, 'init', async () => {});
  t.mock.method(embeddingPipeline, 'getModelId', () => model);
  t.mock.method(embeddingPipeline, 'isServerBacked', () => true);
  t.mock.method(embeddingPipeline, 'embedDocuments', async (texts: string[]) => texts.map(() => [1, 0]));
  const process = (opts: Partial<Parameters<IndexingEngine['process']>[4]> = {}) =>
    engine.run(() => engine.process(store, { info() {}, warn() {} }, items, model,
      { kind: 'bulk', mode: 'abstract', ...opts } as Parameters<IndexingEngine['process']>[4],
      ids => invalidated.push(ids)));
  return { engine, store, items, writes, invalidated, process, model };
}

test('bulk and model coverage write bounded checkpoints and release the writer', async t => {
  const { process, writes, invalidated, engine } = fixture(t, 21);
  const totals = await process();
  assert.equal(totals.recorded, 21);
  assert.deepEqual(writes.map(r => r.length), [10, 10, 1]);
  assert.deepEqual(invalidated.at(-1), [21]);
  await process({ kind: 'model' });
  assert.equal(writes.length, 6);
  assert.equal(engine.busy, false);
});

test('selection deduplicates items and only ordinary bulk skips existing coverage', async t => {
  const { engine, items, store } = fixture(t, 3);
  items[2].deleted = true;
  store.getIndexedKeys = async identities => {
    assert.deepEqual(identities.map(id => id.itemKey), items.slice(0, 2).map(item => item.key));
    return new Set(['user|' + items[0].key]);
  };
  const inputs = [...items, items[1]];
  assert.deepEqual((await engine.select(store, inputs, 'bulk')).targets, [items[1]]);
  assert.deepEqual((await engine.select(store, inputs, 'backfill')).targets, items.slice(0, 2));
});

test('an all-reused automatic update does not initialize the model', async t => {
  const { process, store } = fixture(t);
  store.getChunkTextEmbeddings = async () => new Map([['passage', [1,0]]]);
  t.mock.method(embeddingPipeline, 'init', async () => { throw Error('offline'); });
  const result = await process({ kind: 'auto' });
  assert.equal(result.reused, 1);
  assert.equal(result.recorded, 1);
});

test('unchanged notes cause no write', async t => {
  const { process, store, writes } = fixture(t);
  store.needsReindexByIdentity = async () => false;
  const result = await process({ kind: 'backfill' });
  assert.equal(result.guarded, 1);
  assert.deepEqual(writes, []);
});

test('a late cancellation keeps committed checkpoints and releases the writer', async t => {
  const { process, engine, writes } = fixture(t, 11);
  let cancel = false;
  await assert.rejects(process({
    onSaving: batch => { cancel = batch.number === 2; },
    checkpoint: async () => { if (cancel) throw Error('cancel'); },
  }), /cancel/);
  assert.equal(engine.busy, false);
  assert.deepEqual(writes.map(r => r.length), [10]);
});

test('items trashed during embedding cannot be resurrected', async t => {
  const { process, items, writes } = fixture(t, 2);
  const result = await process({ onSaving: () => { items[0].deleted = true; } });
  assert.equal(result.recorded, 1);
  assert.deepEqual(writes[0].map(row => row.itemId), [2]);
});

test('wrong model and incomplete server replies never reach the store', async t => {
  const { process, engine, writes } = fixture(t);
  t.mock.method(embeddingPipeline, 'embedDocuments', async () => []);
  await assert.rejects(process(), /Incomplete/);
  t.mock.method(embeddingPipeline, 'getModelId', () => 'different');
  await assert.rejects(process(), /model/);
  assert.deepEqual(writes, []);
  assert.equal(engine.busy, false);
});

test('busy writers reject maintenance and replay coalesced automatic work after failure', async t => {
  const { engine, items } = fixture(t, 2);
  let completed!: (ids: number[]) => void;
  const done = new Promise<number[]>(resolve => { completed = resolve; });
  const task = async (batch: typeof items) => { completed(batch.map(item => item.id)); };
  await assert.rejects(engine.run(async () => {
    await assert.rejects(engine.maintain(async () => {}), /already in progress/);
    await engine.auto(items, task);
    await engine.auto([items[0]], task);
    items[1].deleted = true;
    throw Error('interrupted');
  }), /interrupted/);
  assert.deepEqual(await done, [1]);
});

test('failed initialization leaves the old index in place on rebuild', async t => {
  const { engine, store, model } = fixture(t);
  let cleared = false;
  store.clear = async () => { cleared = true; };
  t.mock.method(embeddingPipeline, 'init', async () => { throw Error('not ready'); });
  await assert.rejects(engine.run(() => engine.prepareBulk(store, model, async () => {}, true)), /not ready/);
  assert.equal(cleared, false);
});

test('a failed store transaction reports no checkpoint or invalidation', async t => {
  const { engine, store, process, invalidated } = fixture(t);
  store.putBatch = async () => { throw Error('database busy'); };
  let committed = false;
  await assert.rejects(process({ onCommit: () => { committed = true; } }), /database busy/);
  assert.equal(engine.busy, false);
  assert.equal(committed, false);
  assert.deepEqual(invalidated, []);
});

test('maintenance rejects a competing clear and defers notifier cleanup until the end', async () => {
  const engine = new IndexingEngine();
  const steps: string[] = [];
  const store = { purgeOrphans: async () => {
    steps.push('purge');
    await engine.cleanup(async () => { steps.push('cleanup'); });
    await assert.rejects(engine.clear(store), /already in progress/);
    steps.push('committed');
    return 3;
  } } as unknown as IVectorStore;
  assert.equal(await engine.purgeOrphans(store), 3);
  assert.deepEqual(steps, ['purge', 'committed', 'cleanup']);
});
