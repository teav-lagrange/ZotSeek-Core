import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PaperEmbedding } from '../src/core/storage-types';

const paper = (key: string): PaperEmbedding => ({
  libraryKey: 'user', itemKey: key, chunkIndex: 0, title: key,
  textSource: 'summary', chunkText: key + ' text', embedding: [1, 0],
  modelId: 'm', indexedAt: '2026-01-01T00:00:00.000Z', contentHash: key,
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
