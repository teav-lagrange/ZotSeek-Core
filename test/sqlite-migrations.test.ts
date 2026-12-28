import { makeDB, sqlite, type DatabaseSync } from './helpers/sqlite-db';
import { installZoteroStub } from './helpers/zotero-stub';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_VERSION, VectorStoreSQLite } from '../src/core/vector-store-sqlite';
import { checkCurrentSchema } from '../src/dev/suites/task-37b-schema-v9';

function fixture(t: TestContext, after?: Parameters<typeof makeDB>[1], copy = copyFileSync) {
  const dir = mkdtempSync(join(tmpdir(), 'zotseek-migration-'));
  const file = join(dir, 'index.sqlite');
  const db = new sqlite.DatabaseSync(':memory:');
  const z = installZoteroStub();
  z.DB = makeDB(db, after);
  z.Libraries = { userLibraryID: 1, get: () => ({ libraryType: 'user' }) };
  z.Items.getIDFromLibraryAndKey = (_library: number, key: string) => key === 'AAAA1111' ? 42 : 43;
  (globalThis as any).IOUtils = { copy: (from: string, to: string) => copy(from, to) };
  db.exec('PRAGMA foreign_keys=ON');
  db.prepare('ATTACH ? AS zotseek').all(file);
  class Store extends VectorStoreSQLite {
    protected override getDbPath() { return file; }
  }
  t.after(() => {
    db.close();
    delete (globalThis as any).IOUtils;
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new Store();
  const reopen = async () => {
    await store.detachDatabase();
    const next = new Store();
    await next.init();
    return next;
  };
  return { db, file, store, reopen };
}

async function assertCurrentSchema(store: VectorStoreSQLite) {
  assert.equal(await store.getMetadata('schema_version'), SCHEMA_VERSION);
  const checks = await checkCurrentSchema();
  assert.deepEqual(checks.filter(check => check.status !== 'pass'), []);
}

function seedV7(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE zotseek.metadata(key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO zotseek.metadata VALUES ('schema_version','7'), ('indexingMode','full');
    CREATE TABLE zotseek.items(item_id INTEGER PRIMARY KEY, item_key TEXT, library_id INTEGER,
      title TEXT, abstract TEXT, model_id TEXT, indexed_at TEXT, content_hash TEXT,
      was_truncated INTEGER, pages_indexed INTEGER, pages_total INTEGER);
    INSERT INTO zotseek.items VALUES(42,'AAAA1111',1,'Article','Abstract','m','2026-03-04','hash',1,4,6);
    CREATE TABLE zotseek.chunks(item_id INTEGER, chunk_index INTEGER, chunk_text TEXT, text_source TEXT,
      embedding TEXT, page_number INTEGER, paragraph_index INTEGER, start_char INTEGER,
      end_char INTEGER, bbox TEXT, PRIMARY KEY(item_id,chunk_index));
    INSERT INTO zotseek.chunks VALUES(42,0,'Text','content','[0.6,0.8]',4,2,10,15,'[1,2,3,4]');
    CREATE INDEX zotseek.idx_chunks_item_id ON chunks(item_id);
    CREATE INDEX zotseek.idx_chunks_page_number ON chunks(page_number);`);
}

function indexes(db: DatabaseSync) {
  return db.prepare(`
    SELECT l.name, c.name AS col FROM pragma_index_list('chunks','zotseek') l
    JOIN pragma_index_info(l.name,'zotseek') c WHERE l.name LIKE 'idx_%' ORDER BY l.name
  `).all().map(row => [row.name, row.col]);
}

const expectedIndexes = [['idx_chunks_item_pk', 'item_pk'], ['idx_chunks_page_number', 'page_number']];

function checkBackup(file: string) {
  const backup = new sqlite.DatabaseSync(file + '.v8.bak');
  try {
    assert.equal(backup.prepare("SELECT value FROM metadata WHERE key='schema_version'").all()[0].value, '8');
    const cols = backup.prepare('PRAGMA table_info(chunks)').all();
    assert.deepEqual(cols.filter(c => c.pk).map(c => c.name), ['item_pk', 'chunk_index']);
    assert.ok(!cols.some(c => c.name === 'model_id' || c.name === 'note_key'));
  } finally {
    backup.close();
  }
}

test('an empty index starts at the current schema without reading or changing obsolete tables in the host database', async t => {
  const { db, store, reopen, file } = fixture(t, sql => {
    assert.doesNotMatch(sql, /zs_embeddings|zs_metadata|main\.sqlite_master/i);
  });
  db.exec(`
    CREATE TABLE zs_metadata(key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO zs_metadata VALUES ('schema_version','4');
    CREATE TABLE zs_embeddings AS SELECT 42 AS item_id, 'Original' AS chunk_text;`);
  await store.init();
  for (const firstOpen of [true, false]) {
    const current = firstOpen ? store : await reopen();
    await assertCurrentSchema(current);
    assert.deepEqual(await current.getAll(), []);
    assert.deepEqual(indexes(db), expectedIndexes);
  }
  assert.equal(db.prepare('SELECT value FROM zs_metadata').all()[0].value, '4');
  assert.equal(db.prepare('SELECT chunk_text FROM zs_embeddings').all()[0].chunk_text, 'Original');
  assert.equal(existsSync(file + '.v7.bak') || existsSync(file + '.v8.bak'), false);
});

for (const version of [5, 6]) {
  test('a v' + version + ' file is refused unchanged on both attempts, even with misleading metadata', async t => {
    const { db, file, store, reopen } = fixture(t);
    db.exec(version === 5 ? `
      CREATE TABLE zotseek.embeddings AS SELECT 42 AS item_id, 'Original' AS chunk_text;` : `
      CREATE TABLE zotseek.metadata(key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO zotseek.metadata VALUES ('schema_version','10');
      CREATE TABLE zotseek.items AS SELECT 42 AS item_id, 'AAAA1111' AS item_key, 1 AS library_id;
      CREATE TABLE zotseek.chunks AS SELECT 42 AS item_id, 'Original' AS chunk_text;`);
    const original = readFileSync(file);
    await assert.rejects(store.init(), /requires schema v7/);
    assert.equal(store.isReady(), false);
    assert.ok(!db.prepare('PRAGMA database_list').all().some(row => row.name === 'zotseek'));
    await assert.rejects(reopen(), /requires schema v7/);
    assert.ok(!db.prepare('PRAGMA database_list').all().some(row => row.name === 'zotseek'));
    assert.deepEqual(readFileSync(file), original);
    assert.equal(existsSync(file + '.v7.bak') || existsSync(file + '.v8.bak'), false);
  });
}

test('v7 passages, locations and item status survive migration to the current schema and a restart', async t => {
  const { db, file, store, reopen } = fixture(t);
  seedV7(db);
  await store.init();
  const v7 = new sqlite.DatabaseSync(file + '.v7.bak');
  try {
    assert.equal(v7.prepare("SELECT value FROM metadata WHERE key='schema_version'").all()[0].value, '7');
    assert.equal(v7.prepare('SELECT item_id FROM chunks').all()[0].item_id, 42);
  } finally {
    v7.close();
  }
  checkBackup(file);
  for (const firstOpen of [true, false]) {
    const current = firstOpen ? store : await reopen();
    const rows = await current.getAll();
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.deepEqual([row.itemKey, row.chunkText, row.embedding], ['AAAA1111', 'Text', [0.6, 0.8]]);
    assert.deepEqual([row.pageNumber, row.paragraphIndex, row.startChar, row.endChar, row.bbox],
      [4, 2, 10, 15, '[1,2,3,4]']);
    assert.deepEqual(Object.values(db.prepare(
      'SELECT was_truncated, pages_indexed, pages_total FROM zotseek.item_models').all()[0]), [1, 4, 6]);
    assert.equal(await current.getMetadata('indexingMode'), 'full');
    await assertCurrentSchema(current);
    assert.deepEqual(indexes(db), expectedIndexes);
  }
});

test('v7 identity migration survives an FTS5 merge after each insert', async t => {
  let merges = 0;
  const { db, file, store } = fixture(t, (sql, conn) => {
    if (/INSERT INTO zotseek\.items\s+\(library_key/.test(sql)) {
      conn.exec("INSERT INTO fulltext(fulltext, rank) VALUES ('merge', -100)");
      merges++;
    }
  });
  seedV7(db);
  db.exec(`CREATE VIRTUAL TABLE fulltext USING fts5(content);
    INSERT INTO fulltext(content) VALUES ('synthetic');
    INSERT INTO zotseek.items VALUES(43,'AAAA2222',1,'Second','','m','2026-03-04','other',0,1,1);
    INSERT INTO zotseek.chunks VALUES(43,0,'Other','content','[1,0]',3,0,0,5,NULL);`);
  await store.init();
  assert.equal(merges, 2);
  checkBackup(file);
  assert.deepEqual((await store.getAll()).map(r => [r.itemKey, r.chunkText]),
    [['AAAA1111','Text'], ['AAAA2222','Other']]);
  assert.deepEqual(await store.getCoverage('m'), { total: 2, covered: 2 });
});

for (const marker of ['8', '10']) {
  test('direct v8 startup backs up the real schema and restores both indexes at the v9 checkpoint (marker ' + marker + ')', async t => {
    let v9Indexes: string[][] = [];
    const { db, file, store, reopen } = fixture(t, (sql, conn) => {
      if (/VALUES \('schema_version', '9'\)/.test(sql)) v9Indexes = indexes(conn);
    });
    db.exec(`
      CREATE TABLE zotseek.metadata(key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO zotseek.metadata VALUES ('schema_version','${marker}');
      CREATE TABLE zotseek.items(item_pk INTEGER PRIMARY KEY, library_key TEXT, item_key TEXT,
        title TEXT, abstract TEXT, model_id TEXT, indexed_at TEXT, content_hash TEXT,
        was_truncated INTEGER, pages_indexed INTEGER, pages_total INTEGER, UNIQUE(library_key,item_key));
      INSERT INTO zotseek.items VALUES(1,'user','AAAA1111','Article','','m','2026-03-04','hash',0,1,1);
      CREATE TABLE zotseek.orphan_items(item_pk INTEGER PRIMARY KEY, library_key TEXT, item_key TEXT);
      CREATE TABLE zotseek.chunks(item_pk INTEGER, chunk_index INTEGER, chunk_text TEXT, text_source TEXT,
        embedding TEXT, page_number INTEGER, paragraph_index INTEGER, start_char INTEGER,
        end_char INTEGER, bbox TEXT, PRIMARY KEY(item_pk,chunk_index));
      INSERT INTO zotseek.chunks VALUES(1,0,'Passage','content','[1,0]',1,0,0,7,NULL);
      CREATE INDEX zotseek.idx_chunks_item_pk ON chunks(item_pk);
      CREATE INDEX zotseek.idx_chunks_page_number ON chunks(page_number);`);
    await store.init();
    checkBackup(file);
    assert.deepEqual(v9Indexes, expectedIndexes);
    assert.deepEqual(indexes(db), expectedIndexes);
    await assertCurrentSchema(store);
    assert.equal((await store.getAll())[0].chunkText, 'Passage');
    const again = await reopen();
    assert.deepEqual(indexes(db), expectedIndexes);
    assert.equal((await again.getAll()).length, 1);
  });
}

test('a failed backup leaves the source usable for the next migration attempt', async t => {
  let failed = false;
  const { db, file, store, reopen } = fixture(t, undefined, (from, to) => {
    if (!failed && String(to).endsWith('.v8.bak')) {
      failed = true;
      throw new Error('disk full');
    }
    copyFileSync(from, to);
  });
  seedV7(db);
  await assert.rejects(store.init(), /backup failed.*disk full/);
  assert.equal(existsSync(file + '.v8.bak'), false);
  assert.equal(store.isReady(), false);
  const next = await reopen();
  checkBackup(file);
  assert.equal((await next.getAll())[0].chunkText, 'Text');
  await assertCurrentSchema(next);
});

test('a failed index creation rolls the migration back to v8 and can be retried', async t => {
  let interrupted = false;
  let migrating = false;
  const { db, store, file, reopen } = fixture(t, sql => {
    if (/DROP TABLE zotseek\.chunks_v8/.test(sql)) migrating = true;
    if (!interrupted && migrating && /CREATE INDEX.*idx_chunks_page_number/.test(sql)) {
      interrupted = true;
      throw new Error('index creation interrupted');
    }
  });
  seedV7(db);
  await assert.rejects(store.init(), /index creation interrupted/);
  db.prepare('ATTACH ? AS zotseek').all(file);
  assert.equal(db.prepare("SELECT value FROM zotseek.metadata WHERE key='schema_version'").all()[0].value, '8');
  assert.equal(db.prepare('SELECT chunk_text FROM zotseek.chunks').all()[0].chunk_text, 'Text');
  assert.deepEqual(indexes(db), expectedIndexes);
  const next = await reopen();
  await assertCurrentSchema(next);
  assert.deepEqual(indexes(db), expectedIndexes);
});

test('restart resumes from v9 when the final schema upgrade fails', async t => {
  let interrupted = false;
  const { db, store, file, reopen } = fixture(t, sql => {
    if (!interrupted && /ALTER TABLE zotseek.chunks ADD COLUMN note_key/.test(sql)) {
      interrupted = true;
      throw new Error('conversion interrupted');
    }
  });
  seedV7(db);
  await assert.rejects(store.init(), /conversion interrupted/);
  db.prepare('ATTACH ? AS zotseek').all(file);
  // Only the intermediate transaction committed. Inspect it before opening the store again.
  assert.equal(db.prepare("SELECT value FROM zotseek.metadata WHERE key='schema_version'").all()[0].value, '9');
  const columns = db.prepare('PRAGMA zotseek.table_info(chunks)').all();
  assert.deepEqual(columns.filter(c => c.pk).map(c => c.name), ['item_pk', 'chunk_index', 'model_id']);
  assert.ok(!columns.some(c => c.name === 'note_key' || c.name === 'attachment_key'));
  const [coverage] = db.prepare(`SELECT c.chunk_text, im.pages_indexed FROM zotseek.chunks c
    JOIN zotseek.item_models im USING(item_pk, model_id)`).all();
  assert.deepEqual([coverage.chunk_text, coverage.pages_indexed], ['Text', 4]);
  assert.deepEqual(indexes(db), expectedIndexes);
  const next = await reopen();
  assert.equal((await next.getAll())[0].chunkText, 'Text');
  await assertCurrentSchema(next);
});

test('v10 retains unknown PDF locations and upgrades atomically on restart', async t => {
  let interrupt = false;
  const { db, file, store, reopen } = fixture(t, sql => {
    if (interrupt && /ADD COLUMN attachment_key/.test(sql)) {
      interrupt = false;
      throw new Error('provenance migration interrupted');
    }
  });
  seedV7(db);
  await store.init();
  db.exec(`ALTER TABLE zotseek.chunks DROP COLUMN attachment_key;
    UPDATE zotseek.metadata SET value='10' WHERE key='schema_version'`);
  interrupt = true;
  await assert.rejects(reopen(), /provenance migration interrupted/);
  const old = new sqlite.DatabaseSync(file);
  try {
    assert.equal(old.prepare("SELECT value FROM metadata WHERE key='schema_version'").all()[0].value, '10');
    assert.ok(!old.prepare('PRAGMA table_info(chunks)').all().some(c => c.name === 'attachment_key'));
  } finally {
    old.close();
  }
  const upgraded = await reopen();
  const [legacy] = await upgraded.getAll();
  await assertCurrentSchema(upgraded);
  assert.deepEqual([legacy.chunkText, legacy.pageNumber, legacy.attachmentKey], ['Text', 4, undefined]);
  await upgraded.put({ ...legacy, attachmentKey: 'BBBB3333' });
  const restarted = await reopen();
  await assertCurrentSchema(restarted);
  assert.equal((await restarted.getAll())[0].attachmentKey, 'BBBB3333');
  assert.equal((await restarted.getAllCached(undefined, 'm'))[0].attachmentKey, 'BBBB3333');
});
