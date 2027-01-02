import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PaperEmbedding } from '../src/core/storage-types';

function passage(itemKey: string, textSource: PaperEmbedding['textSource'],
  options: Partial<PaperEmbedding> = {}): PaperEmbedding {
  return {
    libraryKey: 'user', itemKey, title: itemKey, modelId: 'a', textSource,
    chunkIndex: 0, chunkText: itemKey, embedding: [1, 0],
    indexedAt: '2027-01-01T00:00:00.000Z', contentHash: itemKey, ...options,
  };
}

test('repair counts each covered document once, by passage source even with NULL text', async t => {
  const { db, store, zotero } = await openTestStore();
  for (let i = 1; i <= 4; i++) zotero.itemIds.set('1/BODY000' + i, i);
  t.after(() => db.close());
  await store.putBatch([
    passage('BODY0001', 'content'),
    passage('BODY0002', 'methods'), passage('BODY0003', 'findings'),
    passage('BODY0004', 'fulltext', { chunkText: undefined }),
  ]);
  assert.equal(await store.countIndexedItemsWithDocumentText('a'), 4);
  await store.put(passage('BODY0001', 'content', { chunkIndex: 1 }));
  assert.equal(await store.countIndexedItemsWithDocumentText('a'), 4);
});

test('repair requires coverage and a document passage for the same item and model', async t => {
  const { db, store, zotero } = await openTestStore();
  ['SUMMARY1', 'NOTE0001', 'PARTIAL1', 'EMPTY001', 'SWITCH01'].forEach((key, i) =>
    zotero.itemIds.set('1/' + key, i + 1));
  t.after(() => db.close());
  await store.putBatch([
    passage('SUMMARY1', 'summary'), passage('NOTE0001', 'note'),
    passage('ORPHAN01', 'content', { libraryKey: 'orphan' }),
    passage('PARTIAL1', 'content'), passage('EMPTY001', 'content'),
    passage('SWITCH01', 'summary'), passage('SWITCH01', 'content', { modelId: 'b' }),
  ], { skipItemModelsFor: new Set(['user|PARTIAL1']) });
  db.exec("DELETE FROM zotseek.chunks WHERE item_pk IN (SELECT item_pk FROM zotseek.items WHERE item_key = 'EMPTY001')");
  assert.equal(await store.countIndexedItemsWithDocumentText('a'), 0);
  assert.equal(await store.countIndexedItemsWithDocumentText('b'), 1);
  assert.equal(await store.countIndexedItemsWithDocumentText('absent'), 0);
});

test('repeated input identities preserve the original multiplicity of summaries and notes', async t => {
  const { db, store } = await openTestStore();
  t.after(() => db.close());
  const user = passage('SAME0001', 'summary');
  const group = { ...user, libraryKey: 'group:42', chunkText: 'group' };
  await store.putBatch([
    user, { ...user, chunkIndex: 1 },
    passage(user.itemKey, 'note', { chunkIndex: 2, noteKey: 'NOTE0001' }), group,
  ]);
  const inputs = await store.getIndexedInputs([user, group, { ...user }], 'a');
  assert.deepEqual(inputs.get('user|SAME0001')?.summary, ['SAME0001', 'SAME0001']);
  assert.deepEqual(inputs.get('user|SAME0001')?.notes, [{ text: 'SAME0001', noteKey: 'NOTE0001' }]);
  assert.deepEqual(inputs.get('group:42|SAME0001')?.summary, ['group']);
});

test('reads, updates and deletes target the attached index when main has matching rows', async t => {
  const { db, store, zotero } = await openTestStore();
  zotero.itemIds.set('1/SHARED01', 1);
  t.after(() => db.close());
  const item = passage('SHARED01', 'summary');
  await store.put(item);
  const tables = ['items', 'item_models', 'chunks'];
  for (const table of tables) db.exec(`CREATE TABLE main.${table} AS SELECT * FROM zotseek.${table}`);
  // The host has both the same numeric key for another item and the same identity at a different key.
  db.exec(`UPDATE main.items SET item_key = 'HOST0001';
    INSERT INTO main.items SELECT * FROM zotseek.items;
    UPDATE main.items SET item_pk = 99 WHERE item_key = 'SHARED01';
    UPDATE main.items SET title = 'host';
    UPDATE main.item_models SET model_id = 'host';
    UPDATE main.chunks SET chunk_text = 'host'`);
  const host = () => tables.map(table => db.prepare(`SELECT * FROM main.${table}`).all());
  const before = host();

  await store.putBatch([{ ...item, title: 'index' }, passage(item.itemKey, 'content', { chunkIndex: 1 })]);
  const input = (await store.getIndexedInputs([item], 'a')).get('user|SHARED01');
  assert.equal(input?.title, 'index');
  assert.deepEqual(input?.summary, ['SHARED01']);
  assert.equal(await store.countIndexedItemsWithDocumentText('a'), 1);
  await store.deleteChunksForItem('user', item.itemKey, 'a');
  assert.equal(await store.countIndexedItemsWithDocumentText('a'), 0);
  assert.equal(await store.deleteItem('user', item.itemKey), true);
  assert.deepEqual(host(), before);
});

test('purge selects items and diagnostics by their own library keys', async t => {
  const { db, store } = await openTestStore();
  t.after(() => db.close());
  await store.put(passage('ORPHAN01', 'content', { libraryKey: 'orphan' }));
  assert.equal(await store.countOrphans(), 1);
  db.exec(`INSERT INTO zotseek.orphan_items
    SELECT item_pk, 'user', item_key, '2027-01-01', 'other library' FROM zotseek.items;
    INSERT INTO zotseek.orphan_items VALUES (99, 'orphan', 'DETACHED', '2027-01-01', 'missing item')`);
  assert.equal(await store.purgeOrphans(), 1);
  assert.deepEqual(db.prepare('SELECT library_key FROM zotseek.orphan_items').all().map(row => row.library_key), ['user']);
});
