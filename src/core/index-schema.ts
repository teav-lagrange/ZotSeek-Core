/** A compatible v10 snapshot can seed a missing Core file. Only the copy is upgraded. */
declare const Zotero: any;
declare const Components: any;
declare const IOUtils: any;
declare const PathUtils: any;

export const DB_FILE = 'zotseek-core.sqlite';
export const SCHEMA_VERSION = 33;
export const SCHEMA_OWNER = 'zotseek-core';

// Minimum columns shared by v10 and v33. Check chunks.attachment_key separately.
// The full creation DDL, including constraints and indexes, is in docs/schema/v33.sql.
const tables = {
  metadata: 'key value',
  items: 'item_pk library_key item_key title abstract model_id indexed_at content_hash was_truncated pages_indexed pages_total',
  chunks: 'item_pk chunk_index model_id chunk_text text_source embedding page_number paragraph_index start_char end_char bbox note_key',
  item_models: 'item_pk model_id indexed_at content_hash was_truncated pages_indexed pages_total',
  orphan_items: 'item_pk library_key item_key detected_at reason',
};
type Schema = 'zotseek' | 'zs_source' | 'zs_copy' | 'zs_remove';
type Column = { name: string; pk: number; type: string; notnull: number };

function incompatible(source: boolean) {
  return new Error(source
    ? 'Cannot import zotseek.sqlite. Only a compatible v10 index is supported. Quit Zotero, back up and set aside the old index and its sidecars, then restart to reindex.'
    : 'Incompatible zotseek-core.sqlite. Expected a ZotSeek-Core v33 index. Back up the file before rebuilding.');
}

/** Check compatibility before use. Both layouts require a nullable note_key.
 * Reject a source with attachment_key even if it is labelled v10. */
export async function inspectIndex(schema: Schema, allowEmpty = false): Promise<'empty' | 'valid'> {
  const db = Zotero.DB;
  const source = schema === 'zs_source' || schema === 'zs_copy';
  const reject = incompatible(source);
  const names: string[] = await db.columnQueryAsync(
    `SELECT CASE WHEN type='table' THEN name ELSE '' END FROM ${schema}.sqlite_master WHERE type IN ('table','view','trigger') AND name NOT GLOB 'sqlite_*'`);
  if (!names.length && allowEmpty) return 'empty';
  if (names.length !== Object.keys(tables).length || !names.includes('metadata')) throw reject;
  const version = await db.valueQueryAsync(`SELECT value FROM ${schema}.metadata WHERE key='schema_version'`);
  const owner = await db.valueQueryAsync(`SELECT value FROM ${schema}.metadata WHERE key='schema_owner'`);
  if (String(version) !== String(source ? 10 : SCHEMA_VERSION) ||
      (source ? owner !== false && owner != null : owner !== SCHEMA_OWNER)) throw reject;
  for (const [table, required] of Object.entries(tables)) {
    if (!names.includes(table)) throw reject;
    const columns: Column[] = await db.queryAsync(`PRAGMA ${schema}.table_info(${table})`);
    const fields = new Map(columns.map(c => [c.name, c]));
    if (required.split(' ').some(key => !fields.has(key))) throw reject;
    if (table === 'chunks') {
      const pk = columns.filter(c => c.pk).sort((a,b) => a.pk - b.pk).map(c => c.name);
      if (pk.join() !== 'item_pk,chunk_index,model_id' || fields.has('attachment_key') === source) throw reject;
      for (const key of source ? ['note_key'] : ['note_key', 'attachment_key']) {
        const col = fields.get(key)!;
        if (col.type.toUpperCase() !== 'TEXT' || Number(col.notnull)) throw reject;
      }
    }
  }
  return 'valid';
}

export async function stampCore(schema: 'zotseek' | 'zs_copy'): Promise<void> {
  await Zotero.DB.queryAsync(
    `INSERT OR REPLACE INTO ${schema}.metadata (key,value) VALUES ('schema_version',?), ('schema_owner',?)`,
    [String(SCHEMA_VERSION), SCHEMA_OWNER]);
}

/** Compare the expected filename, also through Zotero's directory alias. */
export function isCoreIndexPath(file: string, path = PathUtils.join(Zotero.DataDirectory.dir, DB_FILE)): boolean {
  if (file === path) return true;
  if (typeof Components === 'undefined') return false;
  const dir = Components.classes['@mozilla.org/file/local;1'].createInstance(Components.interfaces.nsIFile);
  dir.initWithPath(Zotero.DataDirectory.dir);
  dir.normalize();
  return file === PathUtils.join(dir.path, DB_FILE);
}

async function usingFile(path: string, schema: 'zs_source' | 'zs_copy' | 'zs_remove', run: () => Promise<void>) {
  await Zotero.DB.queryAsync(`ATTACH DATABASE ? AS ${schema}`, [path]);
  try { await run(); }
  finally { await Zotero.DB.queryAsync(`DETACH DATABASE ${schema}`); }
}

/** VACUUM INTO takes a consistent snapshot including committed WAL pages.
 * Never publish a partial copy, overwrite another writer or stamp the source. */
export async function importIfNeeded(destination: string, requireRunning: () => void): Promise<void> {
  if (await IOUtils.exists(destination)) return;
  const legacy = PathUtils.join(Zotero.DataDirectory.dir, 'zotseek.sqlite');
  if (!await IOUtils.exists(legacy)) return;
  requireRunning();
  const db = Zotero.DB;
  const temp = destination + '.' + Zotero.Utilities.randomString(16) + '.import';
  try {
    let empty = false;
    await usingFile(legacy, 'zs_source', async () => {
      empty = await inspectIndex('zs_source', true) === 'empty';
      if (!empty) await db.queryAsync(`VACUUM zs_source INTO '${temp.replace(/'/g, "''")}'`);
    });
    if (empty) return;
    await usingFile(temp, 'zs_copy', async () => {
      await db.executeTransaction(async () => {
        await inspectIndex('zs_copy');
        await db.queryAsync('ALTER TABLE zs_copy.chunks ADD COLUMN attachment_key TEXT');
        await stampCore('zs_copy');
      });
      if (await db.valueQueryAsync('PRAGMA zs_copy.quick_check') !== 'ok') {
        throw new Error('Imported index failed the SQLite integrity check');
      }
    });
    // Shutdown may have started while SQLite was preparing the private copy.
    requireRunning();
    await IOUtils.move(temp, destination, { noOverwrite: true });
  } finally {
    await IOUtils.remove(temp, { ignoreAbsent: true });
  }
}

async function requireReleasedIndex(): Promise<void> {
  const open: { name: string; file: string }[] = await Zotero.DB.queryAsync('PRAGMA database_list');
  if (open.some(row => row.name === 'zotseek' || row.name === 'zs_remove' ||
    (row.file && isCoreIndexPath(row.file)))) {
    throw new Error('ZotSeek index is still attached');
  }
}

/** A disabled add-on can be uninstalled in a fresh bootstrap scope. */
export async function removeOwnedIndex(): Promise<void> {
  const path = PathUtils.join(Zotero.DataDirectory.dir, DB_FILE);
  const sidecars = ['-journal', '-wal', '-shm'].map(suffix => path + suffix);
  await requireReleasedIndex();
  if (!await IOUtils.exists(path)) {
    for (const file of sidecars) {
      if (await IOUtils.exists(file)) throw new Error('Cannot verify index ownership from sidecar files');
    }
    return;
  }
  await usingFile(path, 'zs_remove', async () => {
    await inspectIndex('zs_remove');
  });
  await requireReleasedIndex();
  for (const file of [path, ...sidecars]) {
    await IOUtils.remove(file, { ignoreAbsent: true });
  }
}
