import { makeDB, sqlite } from './helpers/sqlite-db';
import { installZoteroStub } from './helpers/zotero-stub';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VectorStoreSQLite } from '../src/core/vector-store-sqlite';
import { removeOwnedIndex } from '../src/core/index-schema';
import { checkCurrentSchema } from '../src/dev/suites/task-37b-schema-v9';

function fixture(t: TestContext, after?: Parameters<typeof makeDB>[1]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "zotseek-l'été-")));
  const core = join(dir, 'zotseek-core.sqlite');
  const source = join(dir, 'zotseek.sqlite');
  const db = new sqlite.DatabaseSync(':memory:');
  const z = installZoteroStub();
  z.DB = makeDB(db, after);
  z.DataDirectory = { dir };
  z.Utilities = { randomString: () => 'test' };
  const globals = globalThis as any;
  globals.PathUtils = { join };
  const removed: string[] = [];
  globals.IOUtils = {
    exists: existsSync, stat: statSync,
    remove(file: string) { removed.push(file); rmSync(file, { force: true }); },
    move(from: string, to: string, opts?: { noOverwrite: boolean }) {
      assert.equal(to, core);
      if (!from.endsWith('.compact')) {
        assert.equal(opts?.noOverwrite, true);
        assert.equal(existsSync(to), false);
      }
      renameSync(from, to);
    },
  };
  t.after(() => {
    db.close();
    delete globals.IOUtils;
    delete globals.PathUtils;
    rmSync(dir, { recursive: true, force: true });
  });
  async function open() {
    const store = new VectorStoreSQLite();
    await store.init();
    return store;
  }
  return { db, dir, core, source, open, removed };
}

// Independent fixture. Do not construct the old format with the current writer.
function legacy(file: string, version: number, extra = '') {
  const db = new sqlite.DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO metadata VALUES ('schema_version','${version}'), ('indexingMode','full');
      CREATE TABLE items(item_pk INTEGER PRIMARY KEY, library_key TEXT, item_key TEXT,
        title TEXT, abstract TEXT, model_id TEXT, indexed_at TEXT, content_hash TEXT,
        was_truncated INTEGER, pages_indexed INTEGER, pages_total INTEGER, UNIQUE(library_key,item_key));
      INSERT INTO items VALUES(1,'user','AAAA1111','Article','','m','2026-03-04','hash',0,1,1);
      CREATE TABLE orphan_items(item_pk INTEGER PRIMARY KEY, library_key TEXT, item_key TEXT, detected_at TEXT, reason TEXT);
      CREATE TABLE chunks(item_pk INTEGER, chunk_index INTEGER, chunk_text TEXT, text_source TEXT,
        embedding TEXT, page_number INTEGER, paragraph_index INTEGER, start_char INTEGER,
        end_char INTEGER, bbox TEXT, model_id TEXT, note_key TEXT, PRIMARY KEY(item_pk,chunk_index,model_id));
      INSERT INTO chunks VALUES(1,0,'Text','content','AACAPwAAAAA=',4,NULL,NULL,NULL,NULL,'m',NULL),
        (1,0,'Note','note','AAAAAAAAgD8=',NULL,NULL,NULL,NULL,NULL,'n','NOTE1111');
      CREATE TABLE item_models(item_pk INTEGER,model_id TEXT,indexed_at TEXT,content_hash TEXT,
        was_truncated INTEGER,pages_indexed INTEGER,pages_total INTEGER,PRIMARY KEY(item_pk,model_id));
      INSERT INTO item_models VALUES (1,'m','2026-03-04','hash',0,1,1),(1,'n','2026-03-04','other',0,0,0);
      ${extra}
    `);
  } finally { db.close(); }
}

test('fresh v33 and restart leave host tables alone and remove only the owned file and sidecars', async t => {
  const { db, core, open, removed } = fixture(t);
  db.exec('CREATE TABLE zs_metadata(key TEXT)');
  const store = await open();
  assert.equal(await store.getMetadata('schema_version'), 33);
  assert.equal(await store.getMetadata('schema_owner'), 'zotseek-core');
  assert.equal(store.getDatabasePath(), core);
  await store.close();
  await (await open()).close();
  await removeOwnedIndex();
  assert.deepEqual(removed, ['', '-journal', '-wal', '-shm'].map(s => core + s));
  assert.equal(existsSync(core), false);
  assert.deepEqual(db.prepare('SELECT * FROM zs_metadata').all(), []);
});

test('one v10 snapshot becomes v33 without modifying or reopening the source', async t => {
  const { db, open, source } = fixture(t);
  legacy(source, 10);
  const bytes = readFileSync(source);
  const store = await open();
  assert.equal(await store.getMetadata('schema_version'), 33);
  assert.equal(await store.getMetadata('indexingMode'), 'full');
  assert.deepEqual((await checkCurrentSchema()).filter(c => c.status !== 'pass'), []);
  assert.deepEqual(db.prepare('SELECT model_id,chunk_text,note_key,page_number,attachment_key,embedding FROM zotseek.chunks ORDER BY model_id').all().map(row => Object.values(row)),
    [['m','Text',null,4,null,'AACAPwAAAAA='], ['n','Note','NOTE1111',null,null,'AAAAAAAAgD8=']]);
  assert.equal(db.prepare('SELECT * FROM zotseek.item_models').all().length, 2);
  await store.close();
  assert.deepEqual(readFileSync(source), bytes);
  writeFileSync(source, 'unrelated');
  await (await open()).close();
  await removeOwnedIndex();
  assert.equal(readFileSync(source, 'utf8'), 'unrelated');
});

test('import and compaction bind paths containing an apostrophe and accented letters', async t => {
  const copies: string[] = [];
  const { open, source } = fixture(t, sql => {
    if (sql.startsWith('VACUUM')) copies.push(sql);
  });
  legacy(source, 10);
  const bytes = readFileSync(source);
  const store = await open();
  await store.compactDatabase();
  assert.equal(await store.getCount(), 2);
  await store.close();
  assert.deepEqual(copies, ['VACUUM zs_source INTO ?', 'VACUUM zotseek INTO ?']);
  assert.deepEqual(readFileSync(source), bytes);
});

for (const version of Array.from({length: 35}, (_, i) => i).filter(n => n !== 10)) {
  test(`refuse legacy v${version} even with v10 columns, leaving it untouched`, async t => {
    const { source, core, open } = fixture(t);
    legacy(source, version, version === 11 ? 'ALTER TABLE chunks ADD COLUMN attachment_key TEXT' : '');
    const before = readFileSync(source);
    await assert.rejects(open(), /v10/);
    await removeOwnedIndex();
    assert.deepEqual(readFileSync(source), before);
    assert.equal(existsSync(core), false);
  });
}

for (const sql of ["INSERT INTO metadata VALUES ('schema_owner','other')",
  'ALTER TABLE chunks ADD COLUMN attachment_key TEXT', 'ALTER TABLE chunks DROP COLUMN note_key']) {
  test('refuse incompatible v10 metadata or structure ' + sql, async t => {
    const { source, core, open } = fixture(t);
    legacy(source, 10, sql);
    await assert.rejects(open(), /v10/);
    assert.equal(existsSync(core), false);
  });
}

for (const sql of ["UPDATE zotseek.metadata SET value='other' WHERE key='schema_owner'",
  "DELETE FROM zotseek.metadata WHERE key='schema_owner'",
  "UPDATE zotseek.metadata SET value='34' WHERE key='schema_version'",
  'ALTER TABLE zotseek.chunks DROP COLUMN attachment_key']) {
  test('neither open nor uninstall an unrecognized Core file ' + sql, async t => {
    const { db, core, open } = fixture(t);
    const store = await open();
    db.exec(sql);
    await store.close();
    const before = readFileSync(core);
    await assert.rejects(open(), /v33/);
    await assert.rejects(removeOwnedIndex(), /v33/);
    assert.deepEqual(readFileSync(core), before);
  });
}

test('an interrupted import leaves v10 intact, no published copy, and a clean retry', async t => {
  let fail = true;
  const { source, dir, open } = fixture(t, sql => {
    if (fail && sql.includes('ADD COLUMN attachment_key')) {
      fail = false;
      throw new Error('interrupted');
    }
  });
  legacy(source, 10);
  const bytes = readFileSync(source);
  await assert.rejects(open(), /interrupted/);
  assert.deepEqual(readdirSync(dir), ['zotseek.sqlite']);
  assert.deepEqual(readFileSync(source), bytes);
  await (await open()).close();
});

test('failed compaction reattaches the original before deferred deletions and restart', async t => {
  const { source, open } = fixture(t);
  legacy(source, 10);
  const store = await open();
  const { IndexingEngine } = await import('../src/core/indexing-engine');
  const engine = new IndexingEngine();
  const files = (globalThis as any).IOUtils;
  files.move = async () => {
    await engine.cleanup(async () => { await store.clear(); });
    await assert.rejects(engine.clear(store), /already in progress/);
    throw new Error('move failed');
  };
  await assert.rejects(engine.compact(store), /move failed/);
  assert.equal(await store.getCount(), 0);
  await store.close();
  assert.equal(await (await open()).getCount(), 0);
});
