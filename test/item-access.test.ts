import { installZoteroStub } from './helpers/zotero-stub';
import { installAccessibleItems } from './helpers/accessible-items';
import { database } from './helpers/index-v34';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveItemAccess } from '../src/core/item-access';
import { counts, IndexStoreV34 } from '../src/core/index-store-v34';
import { SearchEngine } from '../src/core/search-engine';
import type { IVectorStore } from '../src/core/storage-factory';

const group = { libraryKey: 'group:42', itemKey: 'PAPER001' };
const user = { libraryKey: 'user', itemKey: group.itemKey };

function fixture() {
  const z = installZoteroStub({ 'zotseek.excludeBooks': false });
  const ids = new Map([['1/PAPER001', 1], ['2/PAPER001', 2]]);
  installAccessibleItems(z, ids);
  const library = z.Libraries.get(2);
  const leave = () => {
    z.Groups.get = () => false;
    z.Libraries.getAll = () => [z.Libraries.get(1)];
  };
  return { z, ids, library, leave };
}

test('the live group, library and item must agree in both directions', () => {
  const { z, ids, library, leave } = fixture();
  for (const libraryKey of ['group:042', 'group:42x', 'group:0', 'group:9007199254740993', 'orphan']) {
    assert.equal(resolveItemAccess({ ...group, libraryKey }).state, 'wait');
  }
  const get = z.Items.get;
  for (const wrong of [{ id: 1 }, { libraryID: 1 }, { key: 'PAPER002' }]) {
    z.Items.get = () => ({ ...get(2), ...wrong });
    assert.equal(resolveItemAccess(group).state, 'wait');
  }
  z.Items.get = get;
  z.Groups.get = () => { throw Error('registry unavailable'); };
  assert.equal(resolveItemAccess(group).state, 'wait');
  z.Groups.get = () => library;
  ids.delete('2/PAPER001');
  assert.equal(resolveItemAccess(group).state, 'wait');
  assert.equal(resolveItemAccess(user).state, 'ready');
  leave();
  assert.equal(resolveItemAccess(group).state, 'out');
});

test('reject inaccessible similarity sources before consulting the index, including stale local IDs', async () => {
  const { z, ids, leave } = fixture();
  const old = z.Items.get(2);
  const get = z.Items.get;
  ids.set('2/PAPER001', 7);
  z.Items.get = (id: number) => id === 2 ? old : get(id);
  const store = { isReady: () => assert.fail('should not open this index') } as unknown as IVectorStore;
  const engine = new SearchEngine(undefined, store);
  await assert.rejects(engine.findSimilar(2), /not indexed/);
  leave();
  await assert.rejects(engine.findSimilarByIdentity(group.libraryKey, group.itemKey), /not indexed/);
});

test('T105–T108 also govern v34 cache hits, reconnects and writes without removing stored data', async t => {
  const { ids, library, leave } = fixture();
  const { db, open } = database(t);
  const store = new IndexStoreV34(open);
  const scope = { modelId: 'local', dimensions: 2, mode: 'abstract' as const, includeChildNotes: false };
  const attempts = [user, group].map(id => ({
    ...id, title: 'Same title', abstract: null, success: true,
    indexedAt: '2027-01-02T12:00:00Z', contentHash: 'first',
    chunks: [{ sourceType: 'summary' as const, textSource: 'summary' as const, chunkText: 'same', embedding: [1, 0] }],
  }));
  async function check(visible: boolean) {
    const rows = await store.read(scope, [user, group, group]);
    const n = visible ? 2 : 1;
    assert.deepEqual(rows.map(row => row.libraryKey), visible ? ['user', 'group:42'] : ['user']);
    assert.deepEqual(counts(rows), { total: n, searchable: n, ready: true, covered: n, pending: 0 });
  }
  try {
    await store.write(store.begin(scope), attempts);
    await check(true);
    library.getDataLoaded = () => false;
    await check(false);
    library.getDataLoaded = () => true;
    await check(true);
    ids.delete('2/PAPER001');
    await check(false);
    ids.set('2/PAPER001', 7);
    await check(true);
    leave();
    await check(false);
    await assert.rejects(store.write(store.begin(scope), attempts), /authorized scope/);
    await store.reconnect();
    await check(false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chunks').all()[0].n, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM item_models WHERE content_hash='first'").all()[0].n, 2);
    assert.equal(await store.remove(group, 'confirmed'), true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chunks').all()[0].n, 1);
  } finally {
    await store.close();
  }
});

test('a later search rebinds the stable key without rewriting the warm cache', async () => {
  const { ids } = fixture();
  const cached = Object.freeze({ ...group, itemId: 2, itemPk: 10, title: 'Paper', textSource: 'summary',
    chunkIndex: 0, embedding: new Float32Array([1, 0]) });
  const engine = new SearchEngine(undefined, {
    getAllCached: async () => [cached],
  } as unknown as IVectorStore);
  const hits = async () => (await engine.search('', { queryEmbedding: new Float32Array([1, 0]) },
    undefined, false)).map(row => row.itemId);
  assert.deepEqual(await hits(), [2]);
  ids.delete('2/PAPER001');
  assert.deepEqual(await hits(), []);
  ids.set('2/PAPER001', 7);
  assert.deepEqual(await hits(), [7]);
  assert.equal(cached.itemId, 2);
});
