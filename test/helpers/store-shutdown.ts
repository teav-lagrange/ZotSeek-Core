import { makeDB, sqlite } from './sqlite-db';
import { installZoteroStub } from './zotero-stub';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB_FILE } from '../../src/core/index-schema';
import { VectorStoreSQLite } from '../../src/core/vector-store-sqlite';

export function barrier() {
  let release!: () => void, enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, wait() { enter(); return held; } };
}

export function fixture(t: TestContext) {
  // PRAGMA database_list uses the canonical path, including on macOS.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'zotseek-shutdown-')));
  const path = join(dir, DB_FILE);
  const db = new sqlite.DatabaseSync(':memory:');
  const z = installZoteroStub();
  const hooks: {
    exists?: () => Promise<void>;
    beforeQuery?: (sql: string) => Promise<void>;
    beforeMove?: () => Promise<void>;
    queued?: () => Promise<void>;
    beforeBegin?: () => Promise<void>;
    commit?: () => Promise<void>;
  } = {};
  const connections: Array<() => Promise<void>> = [];
  const driver = makeDB(db);
  z.DB = {
    ...driver,
    async queryAsync(...args: Parameters<typeof driver.queryAsync>) {
      if (hooks.beforeQuery) await hooks.beforeQuery(args[0]);
      return driver.queryAsync(...args);
    },
    onConnect(callback: () => Promise<void>) { connections.push(callback); },
    async executeTransaction(body: () => Promise<void>) {
      await hooks.queued?.();
      await driver.executeTransaction(async () => {
        await body();
        await hooks.commit?.();
      }, hooks.beforeBegin);
    },
  };
  z.DataDirectory = { dir };
  z.Utilities = { randomString: () => 'shutdown' };
  const globals = globalThis as any;
  globals.PathUtils = { join };
  globals.IOUtils = {
    async exists(file: string) { await hooks.exists?.(); return existsSync(file); },
    stat: statSync,
    async move(from: string, to: string, options?: { noOverwrite?: boolean }) {
      await hooks.beforeMove?.();
      if (options?.noOverwrite) assert.equal(existsSync(to), false);
      renameSync(from, to);
    },
    remove(file: string) { rmSync(file, { force: true }); },
  };
  t.after(() => {
    db.close();
    delete globals.IOUtils;
    delete globals.PathUtils;
    rmSync(dir, { force: true, recursive: true });
  });
  const attached = () => db.prepare('PRAGMA database_list').all().some(r => r.name === 'zotseek');
  return { z, db, dir, path, hooks, connections, attached, store: new VectorStoreSQLite() };
}
