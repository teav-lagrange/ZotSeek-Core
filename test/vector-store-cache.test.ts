/**
 * The index cache never expires, so a write that does not invalidate it would
 * leave searches wrong until Zotero restarts. These pin every write path, and
 * the paged read that fills the cache.
 */

import { openTestStore, DatabaseSync } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PaperEmbedding, VectorStoreSQLite } from '../src/core/vector-store-sqlite';
import { IndexChangedError } from '../src/core/index-revision';
import type { CachedEmbedding } from '../src/core/embedding-cache';

function paper(itemKey: string, overrides: Partial<PaperEmbedding> = {}): PaperEmbedding {
  return {
    libraryKey: 'user',
    itemKey,
    chunkIndex: 0,
    title: `Paper ${itemKey}`,
    textSource: 'abstract',
    embedding: [1, 0, 0],
    modelId: 'model-a',
    indexedAt: '2026-01-01T00:00:00.000Z',
    contentHash: 'hash',
    ...overrides,
  };
}

/** Two papers, one of them with two chunks and a second model: something for every delete to remove. */
async function filledStore() {
  const opened = await openTestStore();
  await opened.store.putBatch([
    paper('AAAA1111'),
    paper('AAAA1111', { chunkIndex: 1 }),
    paper('AAAA1111', { modelId: 'model-b' }),
    paper('CCCC3333'),
  ]);
  return opened;
}

const byIdentity = (rows: Array<{ itemPk: number; chunkIndex: number; modelId: string }>) =>
  rows.map((r) => `${r.itemPk}/${r.chunkIndex}/${r.modelId}`).sort();

function stored(db: DatabaseSync) {
  return byIdentity(db.prepare(
    `SELECT c.item_pk AS itemPk, c.chunk_index AS chunkIndex, c.model_id AS modelId
     FROM zotseek.chunks c INNER JOIN zotseek.items i ON c.item_pk = i.item_pk`,
  ).all() as any);
}

const writes: Record<string, (store: VectorStoreSQLite) => Promise<unknown>> = {
  put: (s) => s.put(paper('BBBB2222')),
  putBatch: (s) => s.putBatch([paper('BBBB2222')]),
  deleteItem: (s) => s.deleteItem('user', 'AAAA1111'),
  deleteChunksForItem: (s) => s.deleteChunksForItem('user', 'AAAA1111', 'model-a'),
  clear: (s) => s.clear(),
  deleteModelEmbeddings: (s) => s.deleteModelEmbeddings('model-a'),
};

for (const [name, write] of Object.entries(writes)) {
  test(`${name} is visible to the next cached read`, async () => {
    const { store, db } = await filledStore();
    const before = byIdentity(await store.getAllCached());
    assert.deepEqual(before, stored(db));

    await write(store);

    assert.notDeepEqual(stored(db), before);
    assert.deepEqual(byIdentity(await store.getAllCached()), stored(db));
  });
}

// The dialogs are separate bundles: what they read is written by the plugin's own store.
const elsewhereWrites: Record<string, (store: VectorStoreSQLite) => Promise<unknown>> = {
  'a delete': (s) => s.deleteItem('user', 'AAAA1111'),
  'an add': (s) => s.put(paper('BBBB2222')),
  // clear() restarts item_pk, so a stale row would point at another paper's passage.
  'a clear and rebuild': async (s) => { await s.clear(); await s.putBatch([paper('DDDD4444')]); },
};

for (const [name, write] of Object.entries(elsewhereWrites)) {
  test(`${name} through one store is seen by another`, async () => {
    const { store, secondStore, db } = await filledStore();
    const reader = secondStore();
    const identities = async () => (await reader.getAllCached()).map((r) => `${r.itemKey}/${r.chunkIndex}/${r.modelId}`).sort();
    const before = await identities();

    await write(store);

    assert.notDeepEqual(await identities(), before);
    assert.deepEqual(byIdentity(await reader.getAllCached()), stored(db));
  });
}

// Zotero's queryAsync does not wait for an open transaction, so a load can read
// deletions that are then rolled back.
for (const name of ['deleteItem', 'deleteChunksForItem', 'clear', 'deleteModelEmbeddings']) {
  test(`a load that overlaps a ${name} which rolls back is not kept`, async () => {
    const { store, db, zotero } = await filledStore();
    const before = stored(db);
    const query = zotero.DB.queryAsync;
    let rejected = false;
    zotero.DB.queryAsync = async (sql: string, ...rest: any[]) => {
      if (/DELETE FROM zotseek\.item_models/.test(sql)) {
        await assert.rejects(store.getAllCached(), IndexChangedError);
        rejected = true;
        throw new Error('locked');
      }
      return query(sql, ...rest);
    };
    await assert.rejects(writes[name](store), /locked/);
    zotero.DB.queryAsync = query;

    assert.equal(rejected, true);
    assert.deepEqual(stored(db), before);
    assert.deepEqual(byIdentity(await store.getAllCached()), before);
  });
}

/** What getAllCached() did to a getAll() row before the load was paged. */
function normalizedAsBefore(e: PaperEmbedding): CachedEmbedding {
  const embedding = new Float32Array(e.embedding);
  let norm = 0;
  for (let i = 0; i < embedding.length; i++) norm += embedding[i] * embedding[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < embedding.length; i++) embedding[i] /= norm;
  }
  return {
    itemPk: e.itemPk!,
    libraryKey: e.libraryKey,
    itemKey: e.itemKey,
    itemId: e.itemId ?? -1,
    chunkIndex: e.chunkIndex,
    title: e.title,
    textSource: e.textSource,
    modelId: e.modelId,
    embedding,
    pageNumber: e.pageNumber,
    paragraphIndex: e.paragraphIndex,
    noteKey: e.noteKey,
    attachmentKey: e.attachmentKey,
  };
}

const plain = (row: CachedEmbedding) => Object.fromEntries(
  Object.entries({ ...row, embedding: Array.from(row.embedding) }).filter(([, v]) => v !== undefined),
);

// Two models' copies of one passage tie on (item_pk, chunk_index).
const inOrder = (rows: CachedEmbedding[]) => [...rows].sort((a, b) =>
  a.itemPk - b.itemPk || a.chunkIndex - b.chunkIndex || a.modelId.localeCompare(b.modelId));

/** A mix of papers, with one of every kind of row the load has to cope with. */
async function pagedStore() {
  const opened = await openTestStore();
  const { store, db, zotero } = opened;
  const keys = Array.from({ length: 120 }, (_, n) => `P${String(n).padStart(7, '0')}`);
  await store.putBatch([
    ...keys.flatMap((key, n) => [
      paper(key, { embedding: [n + 1, 2, 3], abstract: 'An abstract', chunkText: 'A passage' }),
      paper(key, { chunkIndex: 1, embedding: [1, n, 0], textSource: 'methods', pageNumber: 2, paragraphIndex: 0, attachmentKey: 'BBBB3333' }),
    ]),
    paper(keys[0], { chunkIndex: 2, textSource: 'note', noteKey: 'NOTE0001' }),
    paper(keys[0], { modelId: 'model-b', embedding: [1, 2, 3, 4] }),
    paper('LEGACY01'),
    paper('BROKEN01'),
    paper('NOLOCAL1'),
    paper('ORPHAN01', { libraryKey: 'orphan' }),
  ]);
  const setEmbedding = (itemKey: string, stored: string) => db.prepare(
    `UPDATE zotseek.chunks SET embedding = ? WHERE item_pk = (SELECT item_pk FROM zotseek.items WHERE item_key = ?)`,
  ).all(stored, itemKey);
  setEmbedding('LEGACY01', '[3,4,0]');
  setEmbedding('BROKEN01', '%%%');
  [...keys, 'LEGACY01', 'BROKEN01'].forEach((key, n) => zotero.itemIds.set(`1/${key}`, n + 1));
  return opened;
}

/** The SQL of every read made from now on. */
function recordQueries(zotero: any): string[] {
  const seen: string[] = [];
  for (const method of ['queryAsync', 'columnQueryAsync', 'valueQueryAsync']) {
    const real = zotero.DB[method];
    zotero.DB[method] = (sql: string, ...rest: any[]) => {
      seen.push(sql);
      return real(sql, ...rest);
    };
  }
  return seen;
}

/** Every read fails until the returned function is called. */
function failQueries(zotero: any, message: string): () => void {
  const { queryAsync, columnQueryAsync, valueQueryAsync } = zotero.DB;
  const fail = async () => { throw new Error(message); };
  Object.assign(zotero.DB, { queryAsync: fail, columnQueryAsync: fail, valueQueryAsync: fail });
  return () => Object.assign(zotero.DB, { queryAsync, columnQueryAsync, valueQueryAsync });
}

test('the paged load gives what the full read gave', async () => {
  const { store } = await pagedStore();
  const before = (await store.getAll()).map(normalizedAsBefore);
  const after = await store.getAllCached();
  assert.equal(after.length, 245);
  assert.deepEqual(inOrder(after).map(plain), inOrder(before).map(plain));
});

test('the cache load reads neither passage text nor abstract', async () => {
  const { store, zotero } = await pagedStore();
  const seen = recordQueries(zotero);
  await store.getAllCached();
  assert.ok(seen.length > 0);
  assert.ok(seen.every((sql) => !/chunk_text|abstract/.test(sql)));
});

test('a read failure propagates and is retried on the next search', async () => {
  const { store, zotero } = await filledStore();
  const restore = failQueries(zotero, 'no such table: zotseek.items');
  await assert.rejects(store.getAllCached(), /no such table/);
  restore();
  assert.ok((await store.getAllCached()).length > 0);
});

// Rows already read stay in memory until the collector runs, several times the size of the cache.
test('a long load has the garbage collected between pages', async () => {
  const { store } = await openTestStore();
  await store.putBatch(Array.from({ length: 4097 }, (_, chunkIndex) => paper('G0000001', { chunkIndex })));
  let collections = 0;
  (globalThis as any).Components = {
    utils: { schedulePreciseGC: (done: () => void) => { collections++; setImmediate(done); } },
  };
  try {
    const rows = await store.getAllCached();
    assert.deepEqual(rows.map(row => row.chunkIndex), Array.from({ length: 4097 }, (_, i) => i));
  } finally {
    delete (globalThis as any).Components;
  }
  assert.equal(collections, 2); // 5 pages of a single paper, one collection every 2
});

test('put invalidates even when the chunk insert fails', async () => {
  const { store, zotero } = await filledStore();
  await store.getAllCached();
  const query = zotero.DB.queryAsync;
  zotero.DB.queryAsync = async (sql: string, ...rest: any[]) => {
    if (/INTO zotseek\.chunks/.test(sql)) throw new Error('locked');
    return query(sql, ...rest);
  };
  await assert.rejects(store.put(paper('AAAA1111', { title: 'Renamed' })), /locked/);
  zotero.DB.queryAsync = query;
  assert.ok((await store.getAllCached()).some((r) => r.title === 'Renamed'));
});

test('a failed second INSERT rolls back the full replacement and invalidates the cache', async () => {
  const { store, zotero } = await filledStore();
  const before = await store.getAllCached();
  let inserts = 0;
  const query = zotero.DB.queryAsync;
  zotero.DB.queryAsync = async (sql: string, ...rest: any[]) => {
    if (/INTO zotseek\.chunks/.test(sql) && ++inserts === 2) throw new Error('locked');
    return query(sql, ...rest);
  };
  const batch = Array.from({ length: 41 }, (_, chunkIndex) => paper('AAAA1111', { chunkIndex }));
  await assert.rejects(store.putBatch(batch, { replaceItems: true }), /locked/);
  zotero.DB.queryAsync = query;
  const after = await store.getAllCached();
  assert.notEqual(after, before);
  assert.deepEqual(after, before);
});

test('a paper that appears in the library gets its local id without a reload', async () => {
  const { store, zotero } = await filledStore();
  assert.ok((await store.getAllCached()).every((r) => r.itemId === -1));
  zotero.itemIds.set('1/AAAA1111', 42);
  const rows = await store.getAllCached();
  assert.ok(rows.filter((r) => r.itemKey === 'AAAA1111').every((r) => r.itemId === 42));
  assert.ok(rows.filter((r) => r.itemKey === 'CCCC3333').every((r) => r.itemId === -1));
});

test('losing the connection and closing the store invalidate', async () => {
  for (const act of [(s: any) => s.reattachAfterConnectionLoss(), (s: any) => s.close()]) {
    const { store } = await openTestStore();
    const before = store.invalidations;
    await act(store);
    assert.ok(store.invalidations > before);
  }
});

test('every method that writes chunks or items invalidates the cache', () => {
  const src = path.resolve(__dirname, '..', 'src');
  const storeFile = path.join(src, 'core', 'vector-store-sqlite.ts');
  // Runs to the end of the SQL literal, so an exception can be judged on the whole statement.
  const writesIndex = /(INSERT|UPDATE|DELETE|REPLACE)\b[^;`]*(\$\{\w+\}|zotseek)\.(chunks|items)\b[^;`]*/g;

  // Comments go first: one that mentions invalidateCache() must not count.
  const code = fs.readFileSync(storeFile, 'utf8')
    .replace(/^\s*\/\*[\s\S]*?\*\//gm, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const starts = [...code.matchAll(/^  (?:(?:private|protected|public|static|async) +)*(\w+)\(/gm)];
  const methods = starts.map((m, i) => ({
    name: m[1],
    body: code.slice(m.index, starts[i + 1]?.index),
  }));
  methods.push({ name: '(before the first method)', body: code.slice(0, starts[0].index) });

  const writers = methods.filter((m) => m.body.match(writesIndex));
  for (const name of Object.keys(writes)) {
    assert.ok(writers.some((m) => m.name === name), `the scan no longer sees ${name} writing`);
  }

  const allowed = new Set([
    'getOrCreateItemPk', // only put() and putBatch() call it, and they invalidate
  ]);
  const silent = writers
    .filter((m) => !allowed.has(m.name) && !/\b(invalidateCache|invalidatingTransaction|invalidatingWrite)\(/.test(m.body))
    .map((m) => m.name);
  assert.deepEqual(silent, [], 'these write to the index and leave the cache stale');

  // The store's cache cannot see writes made elsewhere. src/dev/ only runs with devMode on.
  const elsewhere: string[] = [];
  for (const file of fs.readdirSync(src, { recursive: true }) as string[]) {
    const full = path.join(src, file);
    if (!file.endsWith('.ts') || full === storeFile || file.split(path.sep)[0] === 'dev') continue;
    for (const [statement] of fs.readFileSync(full, 'utf8').matchAll(writesIndex)) {
      elsewhere.push(`${file}: ${statement}`);
    }
  }
  assert.deepEqual(elsewhere, [], 'only the vector store may write to the index');
});

const NOMIC = 'nomic-embed-text-v1.5';
const BGE = 'bge-m3';

test('passage text comes from the active model, or from the one asked for', async () => {
  const { store, zotero } = await openTestStore();
  await store.putBatch([
    paper('AAAA1111', { modelId: NOMIC, chunkText: 'text A' }),
    paper('AAAA1111', { modelId: BGE, chunkText: 'text B' }),
  ]);
  const [{ itemPk }] = await store.getAllCached();
  const text = async (modelId?: string) =>
    (await store.getChunkTexts([{ itemPk, chunkIndex: 0 }], modelId)).get(`${itemPk}:0`);

  for (const [active, expected, other, otherText] of [[NOMIC, 'text A', BGE, 'text B'], [BGE, 'text B', NOMIC, 'text A']]) {
    zotero.Prefs.set('zotseek.embeddingModel', active);
    assert.equal(await text(), expected);
    assert.equal(await text(other), otherText);
  }
});

test('cold cache applies the library and model in SQL and never widens an unknown scope', async () => {
  const { store, zotero } = await openTestStore();
  zotero.Libraries.get = (id: number) => id === 1 ? { libraryType: 'user' }
    : id === 2 ? { libraryType: 'group', groupID: 42 } : null;
  await store.putBatch([
    paper('SAME0001', { modelId: NOMIC }),
    paper('SAME0001', { modelId: NOMIC, libraryKey: 'group:42' }),
    paper('SAME0001', { modelId: BGE, libraryKey: 'group:42' }),
    paper('SAME0002', { modelId: BGE, libraryKey: 'orphan' }),
  ]);
  const sql = recordQueries(zotero);
  assert.deepEqual(await store.getAllCached(9999, NOMIC), []);
  assert.equal(sql.length, 0);
  const group = await store.getAllCached(2, NOMIC);
  assert.deepEqual(group.map(r => [r.libraryKey, r.modelId]), [['group:42', NOMIC]]);
  assert.match(sql[0], /c\.model_id = \? AND i\.library_key = \?/);
  assert.equal((await store.getAllCached(undefined, NOMIC)).length, 2);
  assert.equal((await store.getAllCached(1, NOMIC)).length, 1);
  assert.equal(sql.length, 2);
  assert.equal((await store.getAllCached(undefined, BGE)).length, 1);
  assert.equal((await store.getAllCached()).length, 3);
  assert.equal(sql.length, 4);
});

test('the cache cursor can split two models of the same passage across pages', async () => {
  const { store, zotero } = await openTestStore();
  const key = 'SPLIT001';
  const sql = recordQueries(zotero);
  await store.putBatch([
    ...Array.from({ length: 1024 }, (_, chunkIndex) => paper(key, { chunkIndex, modelId: BGE })),
    paper(key, { chunkIndex: 1023, modelId: NOMIC }),
  ]);
  const inserts = sql.filter(q => /INTO zotseek\.chunks/.test(q));
  assert.equal(inserts.length, Math.ceil(1025 / Math.floor(480 / 13)));
  assert.ok(inserts.every(q => (q.match(/\?/g) ?? []).length <= 480));
  assert.equal(sql.filter(q => /COUNT\(\*\).*FROM zotseek\.chunks/.test(q)).length, 0);
  sql.length = 0;
  const rows = await store.getAllCached();
  assert.equal(rows.length, 1025);
  assert.deepEqual(rows.slice(-2).map(r => [r.chunkIndex, r.modelId]), [[1023, BGE], [1023, NOMIC]]);
  assert.equal(sql.length, 2);
  assert.ok(sql.every(s => !s.includes('OFFSET')));
});

test('source retrieval, reuse, exact pairs and literal term matching keep columns aligned', async () => {
  const { store, zotero } = await openTestStore();
  const key = 'SAMPLE01';
  await store.putBatch([
    paper(key, { chunkIndex: 1, modelId: NOMIC, chunkText: '50%_off', embedding: [1, 2, 0] }),
    paper(key, { chunkIndex: 2, modelId: NOMIC, chunkText: '500 off', noteKey: 'NOTE0002', textSource: 'note' }),
    paper(key, { chunkIndex: 0, modelId: BGE, chunkText: 'unrelated' }),
    paper('SAMPLE02', { chunkIndex: 1, modelId: NOMIC, chunkText: 'other' }),
  ]);
  const [{ itemPk }] = await store.getAllCached(undefined, NOMIC);
  const queries = recordQueries(zotero);
  const source = await store.getItemChunksByIdentity('user', key);
  assert.deepEqual(source.map(c => c.chunkIndex), [1, 2]);
  assert.equal(source[1].noteKey, 'NOTE0002');
  assert.equal(queries.length, 1);
  assert.equal((await store.getByIdentity('user', key))?.chunkIndex, 1);
  const reuse = await store.getChunkTextEmbeddings('user', key, NOMIC);
  assert.deepEqual(reuse.get('50%_off'), [1, 2, 0]);
  assert.equal(queries.length, 3);
  const terms = await store.getChunkTextsContaining([itemPk], ['%_']);
  assert.deepEqual([...terms.values()], ['50%_off']);
  assert.equal(queries.length, 4);
  const pairs = Array.from({ length: 401 }, (_, n) => ({ itemPk: itemPk + n, chunkIndex: n === 0 ? 1 : 2 }));
  const texts = await store.getChunkTexts([...pairs, ...pairs]);
  assert.deepEqual([...texts.entries()], [[itemPk + ':1', '50%_off']]);
  assert.equal(queries.length, 6);
});

test('bulk coverage and statuses use bounded queries and distinguish missing model coverage', async () => {
  const { store, zotero } = await openTestStore();
  const ids = Array.from({ length: 805 }, (_, i) => ({ libraryKey: 'user', itemKey: 'K' + String(i).padStart(7, '0') }));
  await store.putBatch([
    paper(ids[0].itemKey, { modelId: BGE }),
    paper(ids[400].itemKey, { modelId: NOMIC, wasTruncated: true, pagesIndexed: 2, pagesTotal: 7 }),
    paper(ids[400].itemKey, { modelId: NOMIC, chunkIndex: 2 }),
    paper(ids[400].itemKey, { modelId: BGE, chunkIndex: 1 }),
    paper(ids[804].itemKey, { modelId: NOMIC }),
  ]);
  const sql = recordQueries(zotero);
  const covered = await store.getIndexedKeys(ids);
  assert.deepEqual([...covered].sort(), [400, 804].map(i => 'user|' + ids[i].itemKey));
  assert.equal(sql.length, 3);
  assert.ok(sql.every(q => !q.includes('chunks')));
  const statuses = await store.getIndexStatusByIdentity(ids);
  assert.equal(sql.length, 6);
  assert.deepEqual([...statuses.keys()].sort(), [...covered].sort());
  const status = statuses.get('user|' + ids[400].itemKey)!;
  assert.equal(status.chunkCount, 2);
  assert.equal(status.wasTruncated, true);
  assert.equal(status.pagesIndexed, 2);
  assert.equal(status.pagesTotal, 7);
});

test('scoped keyset pages cross a large paper without repeating or skipping rows', async () => {
  const { store, zotero } = await openTestStore();
  zotero.Libraries.get = () => ({ libraryType: 'group', groupID: 42 });
  const selected = (chunkIndex: number) => paper('SPLIT002', { libraryKey: 'group:42', chunkIndex });
  await store.putBatch([
    paper('SPLIT002'),
    ...Array.from({ length: 2050 }, (_, i) => selected(i)),
    paper('SPLIT003', { libraryKey: 'group:42' }),
  ]);
  const sql = recordQueries(zotero);
  const rows = await store.getAllCached(2, 'model-a');
  assert.equal(sql.length, 3);
  assert.equal(rows.length, 2051);
  assert.ok(rows.every(r => r.libraryKey === 'group:42'));
  assert.ok(rows.slice(0, -1).every((r, i) => r.itemKey === 'SPLIT002' && r.chunkIndex === i));
  assert.equal(rows.at(-1)?.itemKey, 'SPLIT003');
});

test('coverage and per-model statistics distinguish partial items and missing chunks', async () => {
  const { store, zotero } = await openTestStore();
  zotero.itemIds.set('1/FULL0001', 1).set('1/PART0001', 2).set('1/FULL0002', 3);
  await store.putBatch([
    paper('FULL0001'), paper('FULL0001', { chunkIndex: 1 }),
    paper('PART0001'), paper('FULL0002', { modelId: 'model-b' }),
  ], { skipItemModelsFor: new Set(['user|PART0001']) });
  const sql = recordQueries(zotero);
  assert.deepEqual(await store.getCoverage('model-a'), { covered: 1, total: 3 });
  assert.deepEqual(await store.getPerModelStats(), [
    { modelId: 'model-a', items: 2, chunks: 3, storageBytes: 48 },
    { modelId: 'model-b', items: 1, chunks: 1, storageBytes: 16 },
  ]);
  assert.equal(sql.length, 2);
});

async function orphanFixture() {
  const env = await openTestStore();
  const { store, db } = env;
  for (const modelId of [NOMIC, BGE]) {
    await store.putBatch([
      paper('SAME0001', { modelId }),
      paper('SAME0001', { libraryKey: 'group:42', modelId }),
      paper('SAME0001', { libraryKey: 'orphan', modelId }),
    ]);
  }
  db.exec(`INSERT INTO zotseek.orphan_items
    SELECT item_pk, library_key, item_key, '2026-01-01', 'unresolved'
    FROM zotseek.items WHERE library_key = 'orphan'`);
  const tables = () => ['items', 'item_models', 'chunks', 'orphan_items']
    .map(name => db.prepare('SELECT * FROM zotseek.' + name + ' ORDER BY rowid').all());
  return { ...env, tables };
}

test('orphan purge removes both model partitions and keeps unsynced group rows', async () => {
  const { store, tables } = await orphanFixture();
  assert.equal(await store.countOrphans(), 1);
  assert.deepEqual(tables().map(t => t.length), [3, 6, 6, 1]);
  assert.equal(await store.purgeOrphans(), 1);
  assert.deepEqual(tables().map(t => t.length), [2, 4, 4, 0]);
  assert.equal(await store.countOrphans(), 0);
  assert.equal(await store.purgeOrphans(), 0);
  assert.deepEqual(tables()[0].map(r => r.library_key), ['user', 'group:42']);
});

test('a late purge failure rolls back every table and releases cached rows', async () => {
  const { store, tables, zotero } = await orphanFixture();
  const before = tables();
  const cached = await store.getAllCached();
  const query = zotero.DB.queryAsync;
  zotero.DB.queryAsync = async (sql: string, ...args: any[]) => {
    if (sql.includes('DELETE FROM zotseek.items')) throw new Error('forced failure');
    return query(sql, ...args);
  };
  await assert.rejects(store.purgeOrphans(), /forced failure/);
  assert.deepEqual(tables(), before);
  const after = await store.getAllCached();
  assert.notEqual(after, cached);
  assert.deepEqual(after, cached);
});
