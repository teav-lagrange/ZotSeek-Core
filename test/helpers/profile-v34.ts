import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext } from 'node:test';
import { type IndexConnection } from '../../src/core/index-schema-v34';
import { sqlite, type DatabaseSync } from './sqlite-db';

const filename = 'zotseek-core-v34.sqlite';

// Only the Gecko file and connection APIs are doubles. Use real files, SQLite,
// transactions and independent connections with enforcement initially off.
export function profile(t: TestContext) {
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
