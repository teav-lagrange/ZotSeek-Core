import './zotero-stub';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { IndexConnection } from '../../src/core/index-schema-v34';
import { sqlite, type DatabaseSync } from './sqlite-db';

/** Real SQLite connections to one file. Only the Gecko driver boundary is simulated. */
export function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'index-v34-'));
  const path = join(dir, 'zotseek-core-v34.sqlite');
  const db = new sqlite.DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(readFileSync('docs/schema/v34.sql', 'utf8').replace(/zotseek\./g, ''));
  db.exec("INSERT INTO metadata VALUES ('schema_version','34'), ('schema_owner','zotseek-core')");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sql: string[] = [];
  const hooks = { after: async (_query: string, _conn: DatabaseSync) => {} };
  async function open(): Promise<IndexConnection> {
    const conn = new sqlite.DatabaseSync(path);
    conn.exec('PRAGMA foreign_keys=ON');
    return {
      TRANSACTION_IMMEDIATE: 'IMMEDIATE',
      async execute(query, params = []) {
        sql.push(query);
        const rows = conn.prepare(query).all(...params);
        await hooks.after(query, conn);
        return rows.map(row => ({ getResultByIndex: i => Object.values(row)[i] }));
      },
      async executeTransaction(body, type = 'DEFERRED') {
        conn.exec('BEGIN ' + type);
        try {
          await body();
          conn.exec('COMMIT');
        } catch (error) {
          conn.exec('ROLLBACK');
          throw error;
        }
      },
      async close() { conn.close(); },
    };
  }
  return { path, db, sql, hooks, open };
}
