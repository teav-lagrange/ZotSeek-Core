import { openTestStore } from './helpers/sqlite-db';
import { fixture } from './helpers/store-shutdown';
import { VectorStoreSQLite } from '../src/core/vector-store-sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PaperEmbedding } from '../src/core/storage-types';

const paper = (key: string): PaperEmbedding => ({
  libraryKey: 'user', itemKey: key, chunkIndex: 0, title: key,
  textSource: 'summary', chunkText: key + ' text', embedding: [1, 0],
  modelId: 'm', indexedAt: '2026-01-01T00:00:00.000Z', contentHash: key,
});

for (const target of ['item', 'all passages', 'one model']) {
  test(`a queued deletion of ${target} cannot follow a reused item_pk`, async t => {
    const { store, hooks, db } = fixture(t);
    const other = new VectorStoreSQLite();
    const original = paper('OLD00001');
    const replacement = paper('NEW00002');
    await store.putBatch([original]);
    await other.init();
    const keys = () => db.prepare('SELECT item_pk FROM zotseek.items').all();
    const first = keys();

    // Simulate another store rebuilding the index before Zotero starts the transaction.
    hooks.queued = async () => {
      hooks.queued = undefined;
      await other.clear();
      await other.putBatch([replacement]);
      assert.deepEqual(keys(), first);
    };
    if (target === 'item') {
      assert.equal(await store.deleteItem('user', original.itemKey), false);
    } else {
      await store.deleteChunksForItem('user', original.itemKey, target === 'one model' ? 'm' : undefined);
    }

    const remaining = db.prepare(`SELECT item_key, c.chunk_text, im.content_hash
      FROM zotseek.items JOIN zotseek.chunks c USING(item_pk)
      JOIN zotseek.item_models im USING(item_pk, model_id)`).all().map(row => Object.values(row));
    assert.deepEqual(remaining, [[replacement.itemKey, replacement.chunkText, replacement.contentHash]]);
  });
}

test('deleting an absent identity skips the transaction and keeps the cache', async t => {
  const { store, hooks } = fixture(t);
  await store.putBatch([paper('KEEP0001')]);
  const cached = await store.getAllCached(undefined, 'm');
  hooks.queued = async () => assert.fail('Unexpected transaction');
  assert.equal(await store.deleteItem('user', 'MISSING1'), false);
  await store.deleteChunksForItem('user', 'MISSING1');
  assert.equal(await store.getAllCached(undefined, 'm'), cached);
});

test('a concurrent FTS5 merge cannot redirect new passages or their model coverage', async () => {
  let merges = 0;
  let armed = false;
  const { db, store } = await openTestStore({}, (sql, conn) => {
    if (armed && /INSERT INTO zotseek\.items\b/.test(sql)) {
      conn.exec("INSERT INTO fulltext(fulltext, rank) VALUES ('merge', -100)");
      merges++;
    }
  });
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE VIRTUAL TABLE fulltext USING fts5(content);
    INSERT INTO fulltext(content) VALUES ('synthetic');`);
  await store.put(paper('AAAA1111'));
  armed = true;
  await store.putBatch([paper('AAAA2222')]);
  await store.put(paper('AAAA3333'));
  assert.equal(merges, 2);
  assert.deepEqual(db.prepare(`SELECT i.item_key, c.chunk_text, im.content_hash
    FROM zotseek.items i JOIN zotseek.chunks c USING(item_pk)
    JOIN zotseek.item_models im USING(item_pk, model_id) ORDER BY i.item_pk`)
    .all().map(row => Object.values(row)), ['AAAA1111', 'AAAA2222', 'AAAA3333']
    .map(key => [key, key + ' text', key]));
});
