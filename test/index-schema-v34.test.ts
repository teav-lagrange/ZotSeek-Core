import assert from 'node:assert/strict';
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openIndexV34, type IndexConnection } from '../src/core/index-schema-v34';
import { sqlite, type DatabaseSync } from './helpers/sqlite-db';

const reference = readFileSync('docs/schema/v34.sql', 'utf8');
const filename = 'zotseek-core-v34.sqlite';

// Only the Gecko file and connection APIs are doubles. Use real files, SQLite,
// transactions and independent connections with enforcement initially off.
function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'zotseek-v34-'));
  const path = join(dir, filename);
  const state = {
    open: 0,
    rollbackObjects: [] as number[],
    after: (_sql: string, _db: DatabaseSync) => {},
    beforeMove: () => {},
  };
  async function openConnection(options: { path: string }): Promise<IndexConnection> {
    const db = new sqlite.DatabaseSync(options.path);
    db.exec('PRAGMA foreign_keys = OFF');
    state.open++;
    return {
      TRANSACTION_IMMEDIATE: 'IMMEDIATE',
      async execute(sql, params = []) {
        const rows = db.prepare(sql).all(...params);
        state.after(sql, db);
        return rows.map(row => ({ getResultByIndex: i => Object.values(row)[i] }));
      },
      async executeTransaction(body, type = 'DEFERRED') {
        db.exec('BEGIN ' + type);
        try {
          await body();
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          state.rollbackObjects.push(db.prepare('SELECT name FROM sqlite_schema').all().length);
          throw error;
        }
      },
      async close() { db.close(); state.open--; },
    };
  }
  class LocalFile {
    path = '';
    initWithPath(value: string) { this.path = value; }
    isSymlink() { return lstatSync(this.path, { throwIfNoEntry: false })?.isSymbolicLink(); }
    exists() { return existsSync(this.path); }
    isFile() { return lstatSync(this.path).isFile(); }
    createUnique(_type: number, mode: number) { writeFileSync(this.path, '', { flag: 'wx', mode }); }
  }
  Object.assign(globalThis, {
    Zotero: { DataDirectory: { dir }, Utilities: { randomString: () => 'unique' } },
    PathUtils: { join },
    Components: {
      classes: { '@mozilla.org/file/local;1': { createInstance: () => new LocalFile() } },
      interfaces: { nsIFile: { NORMAL_FILE_TYPE: 0 } },
      results: { NS_ERROR_FILE_NOT_FOUND: 1 },
    },
    ChromeUtils: { importESModule: () => ({ Sqlite: { openConnection } }) },
    IOUtils: {
      move(from: string, to: string, options: { noOverwrite: boolean }) {
        assert.equal(state.open, 0);
        assert.equal(options.noOverwrite, true);
        state.beforeMove();
        linkSync(from, to);
        unlinkSync(from);
      },
      remove(file: string) { rmSync(file, { force: true }); },
    },
  });
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    assert.equal(state.open, 0, 'all connections closed');
  });
  return { path, dir, state };
}

test('v34 matches the attached reference, survives reopening and leaves older indexes alone', async t => {
  const { dir } = profile(t);
  const old = ['zotseek.sqlite', 'zotseek-core.sqlite'].flatMap(
    base => ['', '-wal', '-journal', '-shm'].map(suffix => base + suffix));
  for (const name of old) writeFileSync(join(dir, name), name);

  const ref = new sqlite.DatabaseSync(':memory:');
  t.after(() => ref.close());
  ref.exec("ATTACH ':memory:' AS zotseek");
  ref.exec(reference);
  const sql = 'SELECT sql FROM sqlite_schema ORDER BY name';
  const expected = ref.prepare(sql.replace('sqlite_schema', 'zotseek.sqlite_schema')).all().map(row => row.sql);
  assert.equal(expected.filter(s => s?.startsWith('CREATE INDEX')).length, 6);
  for (const first of [true, false]) {
    const db = await openIndexV34();
    try {
      const column = async (query: string) => (await db.execute(query)).map(row => row.getResultByIndex(0));
      assert.deepEqual(await column(sql), expected);
      const tables = await column("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name");
      assert.deepEqual(tables, ['chunks', 'item_models', 'items', 'metadata', 'models']);
      let columns = 0;
      for (const table of tables) columns += (await db.execute(`PRAGMA table_info(${table})`)).length;
      assert.equal(columns, 33);
      assert.deepEqual(await column('SELECT value FROM metadata ORDER BY key'), ['zotseek-core', '34']);
      assert.deepEqual(await column('PRAGMA foreign_keys'), [1]);
      await assert.rejects(db.execute("INSERT INTO item_models VALUES (1,1,'abstract',0,NULL,NULL,0,0,1)"), /FOREIGN KEY/);
      if (first) await db.execute("INSERT INTO models (model_id,dimensions) VALUES ('model', 2)");
      assert.deepEqual(await column('SELECT model_id FROM models'), ['model']);
    } finally { await db.close(); }
  }
  for (const name of old) assert.equal(readFileSync(join(dir, name), 'utf8'), name);
  assert.deepEqual(readdirSync(dir).sort(), [...old, filename].sort());
});

test('v34 refuses incomplete or incompatible files without repairing or restamping them', async t => {
  const { path } = profile(t);
  const markers = "INSERT INTO metadata VALUES ('schema_owner','zotseek-core'),('schema_version','34')";
  const schema = reference.replace(/zotseek\./g, '') + '\n' + markers + ';\n';
  for (const sql of [
    '',
    'CREATE TABLE metadata(key,value); ' + markers,
    schema + "DELETE FROM metadata WHERE key='schema_owner'",
    schema + "DELETE FROM metadata WHERE key='schema_version'",
    schema + "UPDATE metadata SET value='other' WHERE key='schema_owner'",
    schema + "UPDATE metadata SET value='33' WHERE key='schema_version'",
    schema + 'DROP INDEX idx_items_identity',
    schema + 'DROP INDEX idx_items_identity; CREATE INDEX idx_items_identity ON items(item_key,library_key)',
    schema.replace(/CONSTRAINT ck_item_models_success.*\n/, ''),
    schema + 'CREATE VIEW extra AS SELECT * FROM chunks',
    schema + "PRAGMA foreign_keys=OFF; INSERT INTO item_models VALUES (1,1,'full',0,NULL,NULL,0,0,1)",
    schema + "PRAGMA ignore_check_constraints=ON; INSERT INTO models VALUES (1,'model',0)",
  ]) {
    const invalid = new sqlite.DatabaseSync(path);
    invalid.exec(sql);
    invalid.close();
    const before = readFileSync(path);
    await assert.rejects(openIndexV34(), /v34/);
    assert.deepEqual(readFileSync(path), before);
    unlinkSync(path);
  }
});

test('v34 creation rolls back on interruption and retries with a fresh file', async t => {
  const { dir, state } = profile(t);
  for (const prefix of ['CREATE TABLE items', 'INSERT INTO metadata']) {
    state.after = sql => { if (sql.startsWith(prefix)) throw new Error('interrupted'); };
    await assert.rejects(openIndexV34(), /interrupted/);
    assert.deepEqual(readdirSync(dir), []);
  }
  assert.deepEqual(state.rollbackObjects, [0, 0]);
  state.after = () => {};
  await (await openIndexV34()).close();
  assert.deepEqual(readdirSync(dir), [filename]);
});

test('v34 refuses a connection that cannot enforce foreign keys', async t => {
  const { state, dir } = profile(t);
  state.after = (sql, db) => { if (sql === 'PRAGMA foreign_keys = ON') db.exec('PRAGMA foreign_keys=OFF'); };
  await assert.rejects(openIndexV34(), /foreign keys/);
  assert.deepEqual(readdirSync(dir), []);
});

test('v34 publication never replaces a competing file or adopts its contents', async t => {
  const { path, state, dir } = profile(t);
  state.beforeMove = () => writeFileSync(path, 'another writer');
  await assert.rejects(openIndexV34(), /EEXIST/);
  assert.equal(readFileSync(path, 'utf8'), 'another writer');
  assert.deepEqual(readdirSync(dir), [filename]);
});

test('v34 refuses sidecars with or without a main file, links and directories before opening SQLite', async t => {
  const { path, dir, state } = profile(t);
  state.after = () => assert.fail('unexpected SQLite access');
  for (const suffix of ['-journal', '-wal', '-shm']) {
    writeFileSync(path + suffix, 'preserve');
    await assert.rejects(openIndexV34(), /sidecar/);
    writeFileSync(path, 'unknown owner');
    await assert.rejects(openIndexV34(), /sidecar/);
    assert.equal(readFileSync(path, 'utf8'), 'unknown owner');
    assert.equal(readFileSync(path + suffix, 'utf8'), 'preserve');
    unlinkSync(path);
    unlinkSync(path + suffix);
  }
  const old = join(dir, 'zotseek-core.sqlite');
  symlinkSync(old, path);
  await assert.rejects(openIndexV34(), /symbolic link/);
  writeFileSync(old, 'preserve');
  await assert.rejects(openIndexV34(), /symbolic link/);
  unlinkSync(path);
  symlinkSync(old, path + '-wal');
  await assert.rejects(openIndexV34(), /symbolic link/);
  assert.equal(readFileSync(old, 'utf8'), 'preserve');
  unlinkSync(path + '-wal');
  mkdirSync(path);
  await assert.rejects(openIndexV34(), /regular file/);
});
