import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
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
    createUnique(type: number, mode: number) {
      if (type === 1) mkdirSync(this.path, { mode });
      else writeFileSync(this.path, '', { flag: 'wx', mode });
    }
  }
  Object.assign(globalThis, {
    Zotero: { DataDirectory: { dir }, Utilities: { randomString: () => 'unique' } },
    PathUtils: { join },
    Components: {
      classes: { '@mozilla.org/file/local;1': { createInstance: () => new LocalFile() } },
      interfaces: { nsIFile: { NORMAL_FILE_TYPE: 0, DIRECTORY_TYPE: 1 } },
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
      copy(from: string, to: string, options: { noOverwrite: boolean }) {
        assert.equal(options.noOverwrite, true);
        copyFileSync(from, to, constants.COPYFILE_EXCL);
      },
      stat: lstatSync,
      read(file: string, { offset = 0, maxBytes }: { offset?: number, maxBytes: number }) {
        return readFileSync(file).subarray(offset, offset + maxBytes);
      },
      computeHexDigest(file: string, algorithm: string) {
        return createHash(algorithm).update(readFileSync(file)).digest('hex');
      },
      remove(file: string, options: { recursive?: boolean }) {
        rmSync(file, { force: true, recursive: !!options.recursive });
      },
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

test('v34 rejects stray sidecars, links and directories before opening SQLite', async t => {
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

// Exit only the fixture process. Spill dirty pages so SQLite must replay
// a real rollback journal to find the last committed version.
function interruptWrite(path: string) {
  const child = spawnSync(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=3; BEGIN IMMEDIATE");
    db.exec("UPDATE metadata SET value='uncommitted' WHERE key='schema_version'");
    db.exec("UPDATE items SET title='uncommitted'");
    const add = db.prepare("INSERT INTO metadata VALUES (?, ?)");
    for (let i = 0; i < 100; i++) add.run('spill' + i, 'x'.repeat(4096));
    process.exit(0);
  `, path], { timeout: 10000 });
  assert.equal(child.status, 0, String(child.stderr));
  assert.equal(readFileSync(path + '-journal').subarray(0, 8).toString('hex'), 'd9d505f920a163d7');
}

test('v34 replays a hot journal and reopens the last committed index for writes', async t => {
  const { dir, path } = profile(t);
  const db = await openIndexV34();
  await db.execute("INSERT INTO items(library_key,item_key,title) VALUES ('user','ITEM0001','saved')");
  await db.close();
  interruptWrite(path);
  const recovered = await openIndexV34();
  try {
    assert.equal((await recovered.execute('SELECT title FROM items'))[0].getResultByIndex(0), 'saved');
    assert.equal((await recovered.execute('SELECT count(*) FROM metadata'))[0].getResultByIndex(0), 2);
    await recovered.execute("UPDATE items SET title='after recovery'");
  } finally { await recovered.close(); }
  assert.deepEqual(readdirSync(dir), [filename]);
  const reopened = await openIndexV34();
  try {
    assert.equal((await reopened.execute('SELECT title FROM items'))[0].getResultByIndex(0), 'after recovery');
  } finally { await reopened.close(); }
});

test('v34 preserves foreign or incompatible indexes with real hot journals', async t => {
  const { dir, path } = profile(t);
  for (const [version, owner] of [[33, 'zotseek-core'], [34, 'foreign']] as const) {
    const db = new sqlite.DatabaseSync(path);
    db.exec(readFileSync(`docs/schema/v${version}.sql`, 'utf8').replace(/zotseek\./g, ''));
    db.prepare("INSERT INTO metadata VALUES ('schema_version', ?), ('schema_owner', ?)").all(String(version), owner);
    db.close();
    interruptWrite(path);
    const before = [readFileSync(path), readFileSync(path + '-journal')];
    await assert.rejects(openIndexV34(), /v34/);
    assert.deepEqual(readdirSync(dir).sort(), [filename, filename + '-journal']);
    assert.deepEqual([readFileSync(path), readFileSync(path + '-journal')], before);
    unlinkSync(path + '-journal');
    unlinkSync(path);
  }
});

test('v34 preserves truncated and multi-database journal candidates for diagnosis', async t => {
  const { path, dir } = profile(t);
  await (await openIndexV34()).close();
  interruptWrite(path);
  const before = readFileSync(path);
  const journal = readFileSync(path + '-journal');
  for (const candidate of [journal.subarray(0, 513), Buffer.concat([journal, journal.subarray(0, 8)])]) {
    writeFileSync(path + '-journal', candidate);
    await assert.rejects(openIndexV34(), /sidecar/);
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readFileSync(path + '-journal'), candidate);
    assert.deepEqual(readdirSync(dir).sort(), [filename, filename + '-journal']);
  }
});

test('v34 stops if a protected file changes while validating the private copy', async t => {
  const { path, dir, state } = profile(t);
  await (await openIndexV34()).close();
  interruptWrite(path);
  const before = readFileSync(path);
  state.after = sql => {
    if (sql === 'PRAGMA foreign_key_check') writeFileSync(path + '-journal', 'changed');
  };
  await assert.rejects(openIndexV34(), /changed during recovery/);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(readFileSync(path + '-journal', 'utf8'), 'changed');
  assert.deepEqual(readdirSync(dir).sort(), [filename, filename + '-journal']);
});
