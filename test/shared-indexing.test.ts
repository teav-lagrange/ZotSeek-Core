import { installZoteroStub } from './helpers/zotero-stub';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine } from './helpers/v33/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import type { IVectorStore } from './helpers/v33/store';
import type { PaperEmbedding } from '../src/core/storage-factory';

function fixture(t: TestContext, n = 1) {
  const z = installZoteroStub();
  const items = Array.from({ length: n }, (_, i) => ({
    id: i + 1, key: 'TEST' + String(i).padStart(4, '0'), libraryID: 1, deleted: false,
    getDisplayTitle: () => 'Sample', getField: () => '', isAttachment: () => false, isNote: () => false,
  }));
  z.Libraries.get = () => ({ libraryType: 'user' });
  z.Items.get = (id: number) => items[id - 1];
  z.Items.getAsync = async (ids: number[]) => ids.map(z.Items.get);
  const model = getActiveModelId();
  const writes: PaperEmbedding[][] = [];
  const invalidated: number[][] = [];
  const store = {
    async isIndexedByIdentity() { return false; },
    async getIndexedInputs() { return new Map(); },
    async needsReindexByIdentity() { return true; },
    async getStoredDocument() { return null; },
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
  const failures = { offline: '', incomplete: false, model };
  const engine = new IndexingEngine({
    async init() { if (failures.offline) throw Error(failures.offline); },
    getModelId: () => failures.model,
    isServerBacked: () => true,
    embedDocuments: async (texts: string[]) => failures.incomplete ? [] : texts.map(() => [1, 0]),
    async embed() { throw Error('unexpected local inference'); },
    async setModel() { throw Error('unexpected model switch'); },
  }, { extractChunksFromItems: extract as any });
  const process = (opts: Partial<Parameters<IndexingEngine['process']>[4]> = {}) =>
    engine.run(() => engine.process(store, { info() {}, warn() {} }, items, model,
      { kind: 'bulk', mode: 'abstract', ...opts } as Parameters<IndexingEngine['process']>[4],
      ids => invalidated.push(ids)));
  return { engine, store, items, writes, invalidated, process, model, failures };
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

test('bulk selection skips unchanged summaries while backfill includes covered items', async t => {
  const { engine, items, store } = fixture(t, 3);
  items[2].deleted = true;
  store.getIndexedInputs = async identities => {
    assert.deepEqual(identities.map(id => id.itemKey), items.slice(0, 2).map(item => item.key));
    return new Map([['user|' + items[0].key,
      { title: 'Sample', abstract: null, summary: ['Sample'], notes: [], wasTruncated: false }]]);
  };
  const inputs = [...items, items[1]];
  assert.deepEqual((await engine.select(store, inputs, 'bulk')).targets, [items[1]]);
  assert.deepEqual((await engine.select(store, inputs, 'backfill')).targets, items.slice(0, 2));
});

test('an all-reused automatic update does not initialize the model', async t => {
  const { process, store, failures } = fixture(t);
  store.getChunkTextEmbeddings = async () => new Map([['passage', [1,0]]]);
  failures.offline = 'offline';
  const result = await process({ kind: 'auto' });
  assert.equal(result.reused, 1);
  assert.equal(result.recorded, 1);
});

test('unchanged notes cause no write', async t => {
  const { process, store, writes } = fixture(t);
  store.needsReindexByIdentity = async () => false;
  const result = await process({ kind: 'backfill' });
  assert.equal(result.unchanged, 1);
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
  const { process, engine, writes, failures } = fixture(t);
  failures.incomplete = true;
  await assert.rejects(process(), /Incomplete/);
  failures.model = 'different';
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
  const { engine, store, model, failures } = fixture(t);
  let cleared = false;
  store.clear = async () => { cleared = true; };
  failures.offline = 'not ready';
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
