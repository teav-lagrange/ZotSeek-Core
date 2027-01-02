/** Isolated v34 store. Never open the old index or attach to Zotero.DB. */
import reference from '../../docs/schema/v34.sql';

declare const ChromeUtils: any;
declare const Components: any;
declare const IOUtils: any;
declare const PathUtils: any;
declare const Zotero: any;

const SCHEMA_OWNER = 'zotseek-core';
const FILE = 'zotseek-core-v34.sqlite';
const SIDECARS = ['-journal', '-wal', '-shm'];
const VERSION = '34';

export interface IndexConnection {
  readonly TRANSACTION_IMMEDIATE: string;
  execute(sql: string, params?: (string | number | null)[]): Promise<{ getResultByIndex(i: number): unknown }[]>;
  executeTransaction(body: () => Promise<void>, type?: string): Promise<void>;
  close(): Promise<void>;
}

// The reference uses an attached, in-memory database for documentation checks.
// Only its CREATE blocks belong in this connection's main database.
const ddl = reference.replace(/^[ \t]*--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean).map(sql => {
  const prefix = /^(CREATE (?:TABLE|INDEX) )zotseek\./;
  if (!prefix.test(sql)) throw new Error('Unexpected statement in v34.sql');
  return sql.replace(prefix, '$1');
});

// Compare full definitions, including CHECK constraints and index column order.
// Ignore formatting, keeping whitespace inside SQL literals significant.
function definitions(statements: string[]): string[] {
  return statements.map(sql => sql.replace(/'(?:''|[^'])*'|\s+/g, s => s.startsWith("'") ? s : ' ')).sort();
}
const expected = definitions(ddl);

async function validate(db: IndexConnection): Promise<void> {
  const objects = await db.execute("SELECT sql FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_*'");
  const actual = definitions(objects.map(row => String(row.getResultByIndex(0))));
  if (actual.length !== expected.length || actual.some((sql, i) => sql !== expected[i])) {
    throw new Error('Incompatible ZotSeek-Core v34 schema');
  }
  const metadata = await db.execute(
    "SELECT key, value FROM metadata WHERE key IN ('schema_owner', 'schema_version')");
  const markers = new Map(metadata.map(row => [row.getResultByIndex(0), row.getResultByIndex(1)]));
  if (markers.get('schema_owner') !== SCHEMA_OWNER || markers.get('schema_version') !== VERSION) {
    throw new Error('Missing or incompatible ZotSeek-Core v34 ownership or version');
  }
  const check = await db.execute('PRAGMA quick_check(1)');
  if (check[0]?.getResultByIndex(0) !== 'ok' || (await db.execute('PRAGMA foreign_key_check')).length) {
    throw new Error('Invalid ZotSeek-Core v34 index data');
  }
}

async function connect(path: string, create: boolean): Promise<IndexConnection> {
  const { Sqlite } = ChromeUtils.importESModule('resource://gre/modules/Sqlite.sys.mjs');
  const db: IndexConnection = await Sqlite.openConnection({
    path, sharedMemoryCache: false, openNotExclusive: Zotero.isMac,
  });
  try {
    // SQLite ignores changes to this connection setting inside a transaction.
    await db.execute('PRAGMA foreign_keys = ON');
    const [fk] = await db.execute('PRAGMA foreign_keys');
    if (fk?.getResultByIndex(0) !== 1) throw new Error('SQLite foreign keys unavailable');
    await db.executeTransaction(async () => {
      if (create) {
        if ((await db.execute('SELECT 1 FROM main.sqlite_schema LIMIT 1')).length) {
          throw new Error('Expected an empty v34 index');
        }
        for (const sql of ddl) await db.execute(sql);
        await db.execute("INSERT INTO metadata (key, value) VALUES ('schema_owner', ?), ('schema_version', ?)",
          [SCHEMA_OWNER, VERSION]);
      }
      await validate(db);
    }, create ? db.TRANSACTION_IMMEDIATE : undefined);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

function localFile(path: string) {
  const file = Components.classes['@mozilla.org/file/local;1'].createInstance(Components.interfaces.nsIFile);
  file.initWithPath(path);
  return file;
}

function regularFileExists(path: string): boolean {
  const file = localFile(path);
  try {
    // Check links before exists(), which can miss a dangling link.
    if (file.isSymlink()) throw new Error('Refusing a symbolic link at the v34 index path');
    if (!file.exists()) return false;
    if (!file.isFile()) throw new Error('Expected a regular file at the v34 index path');
    return true;
  } catch (error) {
    if ((error as { result?: number }).result === Components.results.NS_ERROR_FILE_NOT_FOUND) return false;
    throw error;
  }
}

function requireNoSidecars(path: string, allowJournal = false): void {
  for (const suffix of SIDECARS) {
    if (allowJournal && suffix === '-journal') continue;
    if (regularFileExists(path + suffix)) {
      throw new Error('SQLite sidecar at the v34 path. Preserve the index and its sidecars for recovery.');
    }
  }
}

// SQLite can discard an invalid journal on the first read. Admit only the
// rollback format used by our single-database writer. A trailing signature
// can name a super-journal outside the private directory, so refuse it.
// https://www.sqlite.org/fileformat2.html#the_rollback_journal
async function checkJournal(file: string): Promise<void> {
  const magic = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
  const hasMagic = (bytes: Uint8Array) => magic.every((byte, i) => byte === bytes[i]);
  const reject = new Error('Unsupported SQLite journal sidecar at the v34 path');
  const { size } = await IOUtils.stat(file);
  if (size <= 512) throw reject;
  const header: Uint8Array = await IOUtils.read(file, { maxBytes: 28 });
  const trailer = await IOUtils.read(file, { offset: size - magic.length, maxBytes: magic.length });
  if (!hasMagic(header) || hasMagic(trailer)) throw reject;

  // Reject a truncated first segment before SQLite can silently ignore it.
  const fields = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const records = fields.getInt32(8);
  const sector = fields.getUint32(20);
  const page = fields.getUint32(24);
  const validSize = (n: number) => n >= 512 && n <= 65536 && (n & (n - 1)) === 0;
  if (!fields.getUint32(16) || !validSize(sector) || !validSize(page) || records < -1 ||
      sector + (records === -1 ? 1 : records) * (page + 8) > size) throw reject;
}

// Before SQLite touches a published pair, let it replay a private copy and
// verify the last committed schema, owner, version and data. A failed check
// leaves both originals together. Only SQLite may recover the live journal.
async function verifyRecovery(path: string): Promise<void> {
  requireNoSidecars(path, true);
  const dir = localFile(path + '.' + Zotero.Utilities.randomString(16) + '.recovery');
  dir.createUnique(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o700);
  const copy = PathUtils.join(dir.path, FILE);
  const digest = (file: string): Promise<string> => IOUtils.computeHexDigest(file, 'sha256');
  let databaseHash: string;
  let journalHash: string;
  try {
    await IOUtils.copy(path + '-journal', copy + '-journal', { noOverwrite: true });
    await checkJournal(copy + '-journal');
    await IOUtils.copy(path, copy, { noOverwrite: true });
    databaseHash = await digest(copy);
    journalHash = await digest(copy + '-journal');
    const db = await connect(copy, false);
    await db.close();
    requireNoSidecars(copy);
  } finally {
    await IOUtils.remove(dir.path, { recursive: true });
  }
  if (databaseHash !== await digest(path) || journalHash !== await digest(path + '-journal') ||
      !regularFileExists(path) || !regularFileExists(path + '-journal')) {
    throw new Error('The v34 index changed during recovery verification');
  }
  requireNoSidecars(path, true);
}

export function getIndexPathV34(): string {
  return PathUtils.join(Zotero.DataDirectory.dir, FILE);
}

/** The caller owns the returned connection and must close it. */
export async function openIndexV34(): Promise<IndexConnection> {
  const path = getIndexPathV34();
  const exists = regularFileExists(path);
  if (exists && regularFileExists(path + '-journal')) await verifyRecovery(path);
  else requireNoSidecars(path);
  if (!exists) {
    // A crash before publication can leave only a private file. Never clean up
    // other attempts, or overwrite a database created by a concurrent opener.
    const temp = localFile(path + '.' + Zotero.Utilities.randomString(16) + '.tmp');
    temp.createUnique(Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o600);
    try {
      const db = await connect(temp.path, true);
      await db.close();
      requireNoSidecars(temp.path);
      requireNoSidecars(path);
      if (regularFileExists(path)) throw new Error('A v34 index appeared during creation');
      await IOUtils.move(temp.path, path, { noOverwrite: true });
    } catch (error) {
      for (const suffix of ['', ...SIDECARS]) {
        await IOUtils.remove(temp.path + suffix, { ignoreAbsent: true });
      }
      throw error;
    }
  }
  return connect(path, false);
}

/** Uninstall owns only a closed, positively identified v34 database. Never
 * create a file, replay a journal or touch a legacy database during removal. */
export async function removeOwnedIndex(): Promise<void> {
  const path = getIndexPathV34();
  requireNoSidecars(path);
  if (!regularFileExists(path)) return;
  const before = await IOUtils.computeHexDigest(path, 'sha256');
  const db = await connect(path, false);
  await db.close();
  requireNoSidecars(path);
  if (!regularFileExists(path) || before !== await IOUtils.computeHexDigest(path, 'sha256')) {
    throw new Error('The v34 index changed during uninstall');
  }
  await IOUtils.remove(path, { ignoreAbsent: false });
}
