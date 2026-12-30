/**
 * A VectorStoreSQLite on a real, in-memory SQLite database.
 *
 * `Zotero.DB` is a thin layer over node:sqlite, and the tables come from the
 * store's own createTables(), so the schema cannot drift from the real one.
 */

import './zotero-stub';  // must come before the store, which builds a singleton on import
import { installZoteroStub, ZoteroStub } from './zotero-stub';
import { VectorStoreSQLite } from '../../src/core/vector-store-sqlite';

/** What is used of node:sqlite: the installed Node types predate the module. */
export interface DatabaseSync {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): { all(...params: any[]): any[]; setReturnArrays?(on: boolean): void };
}

export const sqlite: { DatabaseSync: new (path: string) => DatabaseSync } = require('node:sqlite');

class MemoryStore extends VectorStoreSQLite {
  invalidations = 0;
  protected override async ensureInit() {}
  protected override async checkAttachment() {}
  protected override async attachDatabase() {}
  override async detachDatabase() {}
  protected override getDbPath() { return '/nowhere'; }
  override invalidateCache() {
    this.invalidations++;
    super.invalidateCache();
  }
}

type AfterStatement = (sql: string, db: DatabaseSync) => void;

export function makeDB(db: DatabaseSync, afterStatement?: AfterStatement) {
  let transaction: Promise<void> | undefined;

  const run = (sql: string, params: any = [], returnArrays = false): any[] => {
    const statement = db.prepare(sql);
    if (returnArrays) statement.setReturnArrays?.(true);
    const values = (Array.isArray(params) ? params : [params]).map((v) => v ?? null);
    const rows = statement.all(...values);
    afterStatement?.(sql, db);
    return rows;
  };

  return {
    queryAsync: async (sql: string, params?: any, options?: { onRow?: (row: any, cancel: () => void) => void }) => {
      if (!options?.onRow) return run(sql, params);
      let cancelled = false;
      for (const row of run(sql, params, true)) {
        const values = Object.values(row);
        options.onRow({ getResultByIndex: (i: number) => values[i] }, () => { cancelled = true; });
        if (cancelled) break;
      }
      return undefined;
    },
    valueQueryAsync: async (sql: string, params?: any) => {
      const [row] = run(sql, params);
      return row ? Object.values(row)[0] : false;
    },
    columnQueryAsync: async (sql: string, params?: any) =>
      run(sql, params).map((row) => Object.values(row)[0]),
    executeTransaction: async (body: () => Promise<void>, beforeBegin?: () => Promise<void>) => {
      let finish!: () => void;
      transaction = new Promise<void>(resolve => { finish = resolve; });
      try {
        // Zotero reserves the transaction before waiting for a connection.
        if (beforeBegin) await beforeBegin();
        db.exec('BEGIN');
        try {
          await body();
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      } finally {
        transaction = undefined;
        finish();
      }
    },
    inTransaction: () => !!transaction,
    waitForTransaction: () => transaction ?? Promise.resolve(),
    onConnect() {},
  };
}

/**
 * `secondStore()` is another store on the same database and `Zotero`, as a
 * dialog window has: each bundle builds its own.
 *
 * `zotero.itemIds` is what the library holds: `${libraryID}/${itemKey}` to local
 * item ID. A paper absent from it has no local item.
 */
export async function openTestStore(
  prefs: Record<string, unknown> = {},
  afterStatement?: AfterStatement,
): Promise<{ store: MemoryStore; secondStore: () => MemoryStore; db: DatabaseSync; zotero: ZoteroStub }> {
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec(`ATTACH ':memory:' AS zotseek`);

  const zotero = installZoteroStub(prefs);
  zotero.itemIds = new Map<string, number>();
  zotero.DB = makeDB(db, afterStatement);
  zotero.Libraries.userLibraryID = 1;
  zotero.Items.getIDFromLibraryAndKey = (libraryID: number, key: string) =>
    zotero.itemIds.get(`${libraryID}/${key}`) ?? false;

  const secondStore = () => new MemoryStore();
  const store = secondStore();
  await (store as any).createTables();

  return { store, secondStore, db, zotero };
}
