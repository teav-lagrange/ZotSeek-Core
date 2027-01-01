/**
 * The observer that keeps the index, and the copy of it that search reads, in
 * step with what the library no longer holds.
 */

import { openTestStore } from './helpers/sqlite-db'; // must come first
import { test } from 'node:test';
import { installItemProbe } from './helpers/host-reads';
import assert from 'node:assert/strict';
import type { PaperEmbedding } from '../src/core/vector-store-sqlite';

import { IndexingEngine } from '../src/core/indexing-engine';
import { cleanupObserver } from '../src/core/index-cleanup-observer';

const GROUP_ID = 777;
const GROUP_LIBRARY_ID = 3;

function paper(libraryKey: string, itemKey: string): PaperEmbedding {
  return {
    libraryKey,
    itemKey,
    chunkIndex: 0,
    title: `Paper ${itemKey}`,
    textSource: 'abstract',
    embedding: [1, 0, 0],
    modelId: 'model-a',
    indexedAt: '2026-01-01T00:00:00.000Z',
    contentHash: 'hash',
  };
}

/** The plugin's cleanup observer over a store with one paper of a joined group. */
async function observed() {
  const { store, secondStore, db, zotero } = await openTestStore();
  const groups = new Map([[GROUP_ID, { libraryID: GROUP_LIBRARY_ID }]]);
  zotero.Groups = { get: (id: number) => groups.get(id) || false };
  zotero.itemIds.set(`${GROUP_LIBRARY_ID}/GGGG1111`, 42);
  await store.put(paper(`group:${GROUP_ID}`, 'GGGG1111'));

  let observer: any;
  let watched: string[] = [];
  zotero.Notifier = {
    registerObserver: (ref: any, types: string[]) => { observer = ref; watched = types; return 'id'; },
  };
  const { addon } = require('../src/index');
  addon.vectorStore = store;
  addon.registerCleanupObserver();

  const rows = () => db.prepare('SELECT item_pk FROM zotseek.chunks').all().length;
  return {
    /** As Notifier does: only the types an observer asked for reach it. */
    notify: async (event: string, type: string, ids: number[], extraData: any = {}) => {
      if (watched.includes(type)) await observer.notify(event, type, ids, extraData);
    },
    leaveGroup: () => {
      groups.delete(GROUP_ID);
      zotero.itemIds.clear();
    },
    reader: secondStore(),
    rows,
  };
}

test('leaving a group drops its local ids from the cache and keeps its passages', async () => {
  const { notify, leaveGroup, reader, rows } = await observed();
  assert.deepEqual((await reader.getAllCached()).map((r) => r.itemId), [42]);

  leaveGroup();
  // What Zotero.Group#_finalizeErase queues, with no item events
  await notify('delete', 'group', [GROUP_ID], { [GROUP_ID]: { libraryID: GROUP_LIBRARY_ID } });

  assert.deepEqual((await reader.getAllCached()).map((r) => r.itemId), [-1]);
  assert.equal(rows(), 1);
});

test('deletion captures its stable identity and waits for an active writer, including on failure', async () => {
  const { store, zotero } = await openTestStore();
  const engine = new IndexingEngine();
  const invalidated: number[] = [];
  zotero.Items.get = () => undefined;
  zotero.Libraries.get = () => ({ libraryType: 'user' });
  await store.put(paper('user', 'ERASE001'));
  const observer = cleanupObserver({
    engine, ready: async () => store, invalidateCache() {},
    invalidateItems: ids => invalidated.push(...ids),
    logger: { info() {}, error: assert.fail },
  });
  const extra = { 17: { libraryID: 1, key: 'ERASE001' } };
  await assert.rejects(engine.run(async () => {
    await observer.notify('delete', 'item', ['17'], extra);
    extra[17].key = 'CHANGED1';
    assert.equal((await store.getAllCached()).length, 1);
    throw new Error('writer interrupted');
  }), /writer interrupted/);
  assert.deepEqual(invalidated, [17]);
  assert.equal((await store.getAllCached()).length, 0);
  assert.equal(engine.busy, false);
});

test('restoring an item before deferred trash cleanup preserves its vectors', async t => {
  const { store, zotero, db } = await openTestStore();
  t.after(() => db.close());
  const reads = installItemProbe(zotero, db);
  db.exec("INSERT INTO hostItems VALUES (21,1,'RETURN01',1)");
  const engine = new IndexingEngine();
  const invalidated: number[] = [];
  const item = { id: 21, libraryID: 1, key: 'RETURN01', deleted: true };
  zotero.Items.get = () => item;
  zotero.Libraries.get = () => ({ libraryType: 'user' });
  await store.put(paper('user', item.key));
  const observer = cleanupObserver({
    engine, ready: async () => store, invalidateCache() {}, invalidateItems: ids => invalidated.push(...ids),
    logger: { info() {}, error: assert.fail },
  });
  await engine.run(async () => {
    await observer.notify('trash', 'item', [item.id], {});
    db.exec('UPDATE hostItems SET deleted = 0 WHERE id = 21');
    item.deleted = false;
  });
  assert.deepEqual(reads, [[1, item.key]]);
  assert.deepEqual(invalidated, []);
  assert.equal((await store.getAllCached()).length, 1);
});

test('a missing ID or failed trash read preserves passages without blocking permanent deletion', async t => {
  const { store, zotero, db } = await openTestStore();
  t.after(() => db.close());
  const key = 'PENDING1';
  await store.put(paper('user', key));
  let reads = 0;
  zotero.Item = class {
    deleted = true;
    async loadPrimaryData() {
      if (++reads > 1) throw Error('Primary data unavailable');
    }
  };
  assert.equal(await store.deleteItem('user', key, 'if-trashed'), false);
  await assert.rejects(store.deleteItem('user', key, 'if-trashed'), /Primary data unavailable/);
  for (const table of ['items', 'item_models', 'chunks']) {
    assert.equal(db.prepare(`SELECT item_pk FROM zotseek.${table}`).all().length, 1, table);
  }
  assert.equal(await store.deleteItem('user', key), true);
  assert.equal(reads, 2);
  assert.equal((await store.getAllCached()).length, 0);
});
