import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { sqlite } from './helpers/sqlite-db';

function referenceIndex(t: TestContext) {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON; ATTACH ':memory:' AS zotseek");
  db.exec(readFileSync('docs/schema/v34.sql', 'utf8'));
  db.exec(`
    INSERT INTO zotseek.items (library_key, item_key, title) VALUES ('user', 'ITEM0001', '');
    INSERT INTO zotseek.models (model_id, dimensions) VALUES ('A', 2);
  `);
  return db;
}

test('v34 requires metadata keys and values and positive integer model dimensions', t => {
  const db = referenceIndex(t);
  assert.throws(() => db.exec("INSERT INTO zotseek.metadata VALUES (NULL, '34')"), /NOT NULL.*metadata\.key/);
  assert.throws(() => db.exec("INSERT INTO zotseek.metadata VALUES ('schema_version', NULL)"), /NOT NULL.*metadata\.value/);
  const add = db.prepare('INSERT INTO zotseek.models (model_id, dimensions) VALUES (?, ?)');
  for (const size of [0, -1, 1.5, 'unknown']) {
    assert.throws(() => add.all('B', size), /CHECK constraint failed/);
  }
  assert.throws(() => add.all(' ', 2), /CHECK constraint failed/);
  assert.throws(() => add.all('A', 3), /UNIQUE constraint failed/);
  add.all('B', 1);
});

test('v34 stores a failed first attempt (N1) and a verified empty success (N5) without passages', t => {
  const db = referenceIndex(t);
  db.exec(`INSERT INTO zotseek.item_models (item_pk, model_pk, indexing_mode, include_child_notes, needs_retry)
           VALUES (1, 1, 'abstract', 0, 1)`);
  const update = db.prepare('UPDATE zotseek.item_models SET indexed_at=?, content_hash=?, needs_retry=0');
  const date = '2027-01-02T10:00:00Z';
  assert.throws(() => update.all(date, null), /ck_item_models_success/);
  assert.throws(() => update.all(null, 'empty'), /ck_item_models_success/);
  assert.throws(() => update.all(date, ' '), /CHECK constraint failed/);
  assert.throws(() => update.all(' ', 'empty'), /CHECK constraint failed/);
  const state = () => db.prepare('SELECT indexed_at, content_hash, needs_retry FROM zotseek.item_models')
    .all().map(row => [row.indexed_at, row.content_hash, row.needs_retry]);
  assert.deepEqual(state(), [[null, null, 1]]);
  update.all(date, 'empty');
  assert.deepEqual(state(), [[date, 'empty', 0]]);
  assert.deepEqual(db.prepare('SELECT * FROM zotseek.chunks').all(), []);
});

test('v34 keeps six independent configurations including the reserved intermediate mode', t => {
  const db = referenceIndex(t);
  const add = db.prepare(`INSERT INTO zotseek.item_models (item_pk, model_pk, indexing_mode, include_child_notes)
                          VALUES (1, 1, ?, ?)`);
  for (const mode of ['abstract', 'intermediate', 'full']) {
    add.all(mode, 0);
    add.all(mode, 1);
  }
  assert.throws(() => add.all('full', 1), /UNIQUE constraint failed/);
  assert.throws(() => add.all('other', 0), /CHECK constraint failed/);
  assert.throws(() => add.all('full', 2), /CHECK constraint failed/);
  for (const flag of ['needs_update', 'needs_retry', 'was_truncated']) {
    assert.throws(() => db.exec(`UPDATE zotseek.item_models SET ${flag}=2`), /CHECK constraint failed/);
  }
  db.exec(`UPDATE zotseek.item_models SET needs_update=1, needs_retry=1
           WHERE indexing_mode='full' AND include_child_notes=1`);
  const rows = db.prepare('SELECT * FROM zotseek.item_models').all();
  assert.equal(rows.length, 6);
  for (const row of rows) {
    const pending = row.indexing_mode === 'full' && row.include_child_notes === 1 ? 1 : 0;
    assert.deepEqual([row.needs_update, row.needs_retry, row.was_truncated], [pending, pending, 0]);
  }
});

test('v34 preserves children on item UPSERT, restricts model deletion and cascades item deletion', t => {
  const db = referenceIndex(t);
  const add = db.prepare("INSERT INTO zotseek.items (library_key, item_key, title) VALUES (?, ?, 'Item')");
  assert.throws(() => add.all('user', 'ITEM0001'), /UNIQUE constraint failed/);
  assert.throws(() => add.all(' ', 'ITEM0001'), /CHECK constraint failed/);
  assert.throws(() => add.all('user', ''), /CHECK constraint failed/);
  db.exec(`
    INSERT INTO zotseek.items (library_key, item_key, title) VALUES ('group:10', 'ITEM0001', 'Other');
    INSERT INTO zotseek.models VALUES (2, 'B', 2);
    INSERT INTO zotseek.item_models (item_pk, model_pk, indexing_mode, include_child_notes)
      VALUES (1, 1, 'full', 0);
    INSERT INTO zotseek.chunks (item_pk, chunk_index, model_pk, source_type, text_source, embedding)
      VALUES (1, 0, 2, 'summary', 'summary', 'AACAPwAAAAA=');
    INSERT INTO zotseek.items (library_key, item_key, title) VALUES ('user', 'ITEM0001', 'Edited')
      ON CONFLICT (library_key, item_key) DO UPDATE SET title=excluded.title;
  `);
  const items = db.prepare('SELECT item_pk, title FROM zotseek.items ORDER BY item_pk').all();
  assert.deepEqual(items.map(row => [row.item_pk, row.title]), [[1, 'Edited'], [2, 'Other']]);
  // Each model is referenced by just one child table, so both restrictions are exercised.
  for (const model of [1, 2]) {
    assert.throws(() => db.prepare('DELETE FROM zotseek.models WHERE model_pk=?').all(model), /FOREIGN KEY/);
  }
  for (const table of ['item_models', 'chunks']) {
    for (const key of ['item_pk', 'model_pk']) {
      assert.throws(() => db.exec(`UPDATE zotseek.${table} SET ${key}=99`), /FOREIGN KEY/);
    }
  }
  db.exec('DELETE FROM zotseek.items WHERE item_pk=1');
  assert.deepEqual(db.prepare('SELECT * FROM zotseek.item_models').all(), []);
  assert.deepEqual(db.prepare('SELECT * FROM zotseek.chunks').all(), []);
  assert.equal(db.prepare('SELECT * FROM zotseek.models').all().length, 2);
  db.exec('DELETE FROM zotseek.models');
  assert.deepEqual(db.prepare('PRAGMA zotseek.foreign_key_check').all(), []);
});

test('v34 checks passage origins, nonblank embeddings and one-based PDF page numbers', t => {
  const db = referenceIndex(t);
  db.exec(`INSERT INTO zotseek.chunks (item_pk, chunk_index, model_pk, source_type, text_source,
            embedding, attachment_key, note_key, page_number) VALUES
    (1, 0, 1, 'html', 'content', 'AACAPwAAAAA=', 'HTML0001', NULL, NULL),
    (1, 1, 1, 'pdf',  'content', 'AACAPwAAAAA=', 'PDF00001', NULL, 1),
    (1, 2, 1, 'note', 'note',    'AACAPwAAAAA=', NULL, 'NOTE0001', NULL)`);
  const reject = (index: number, change: string, reason: RegExp) =>
    assert.throws(() => db.exec(`UPDATE zotseek.chunks SET ${change} WHERE chunk_index=${index}`), reason);
  reject(0, 'attachment_key=NULL', /ck_chunks_origin/);
  reject(1, "attachment_key=' '", /ck_chunks_origin/);
  reject(2, 'note_key=NULL', /ck_chunks_origin/);
  reject(0, 'page_number=1', /ck_chunks_pdf_page/);
  reject(1, 'page_number=0', /ck_chunks_pdf_page/);
  reject(1, 'start_char=8, end_char=7', /ck_chunks_range/);
  reject(1, "embedding='   '", /CHECK constraint failed/);
});
