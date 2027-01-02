import { database } from './helpers/index-v34';
import { installZoteroStub } from './helpers/zotero-stub';
import { installAccessibleItems } from './helpers/accessible-items';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { getScopeV34, getVectorStore } from '../src/core/storage-factory';
import { VectorStoreV34 } from '../src/core/vector-store-v34';
import { IndexChangedError, indexGeneration } from '../src/core/index-revision';
import { SearchEngine } from '../src/core/search-engine';
import type { Attempt, Passage } from '../src/core/index-rows-v34';

const models = ['server:a', 'server:b'].map(id => ({
  id, label: id, baseUrl: 'http://localhost', serverModelName: id, dimensions: 2, queryPrefix: '', docPrefix: '',
}));
const personal = { libraryKey: 'user', itemKey: 'PAPER001' };
const group = { libraryKey: 'group:42', itemKey: 'PAPER001' };
const summary: Passage = { sourceType: 'summary', textSource: 'summary', chunkText: 'Summary', embedding: [2, 0] };
const pdf: Passage = { sourceType: 'pdf', textSource: 'content', chunkText: '25%_text',
  embedding: [0, 3], attachmentKey: 'PDF00001', pageNumber: 5 };
const note: Passage = { sourceType: 'note', textSource: 'note', chunkText: 'Notes',
  embedding: [1, 1], noteKey: 'NOTE0001' };
const attempt: Attempt = { ...personal, title: 'Title', abstract: null, success: true,
  indexedAt: '2027-01-02T00:00:00Z', contentHash: 'first', chunks: [summary, pdf, note] };

function fixture(t: TestContext) {
  const z = installZoteroStub({
    'zotseek.serverModels': JSON.stringify(models), 'zotseek.embeddingModel': models[0].id,
    'zotseek.indexingMode': 'full', 'zotseek.indexNotes': true,
    'zotseek.excludeBooks': false, 'zotseek.simd.enabled': false,
  });
  const ids = new Map([['1/PAPER001', 11], ['2/PAPER001', 22]]);
  installAccessibleItems(z, ids);
  const file = database(t);
  const store = new VectorStoreV34(file.open);
  t.after(() => store.shutdown());
  const scope = getScopeV34();
  const write = (...attempts: Attempt[]) => store.write(store.begin(scope), attempts);
  return { ...file, z, ids, store, scope, write };
}

test('the production factory supplies one v34 writer and search reader', async () => {
  const store = getVectorStore();
  assert.ok(store instanceof VectorStoreV34);
  assert.equal(getVectorStore().v34, store);
  assert.equal(store.isReady(), false);
  await store.shutdown();
});

test('one shared set of passages per model, exact configuration status, no duplicate statistics', async t => {
  const { store, scope, write, z, db } = fixture(t);
  await store.init();
  assert.equal(store.isReady(), true);
  assert.equal(scope.dimensions, 2);
  assert.throws(() => getScopeV34('unknown'), /Unknown/);
  const narrow = { ...scope, mode: 'abstract' as const, includeChildNotes: false };
  await store.write(store.begin(narrow), [{ ...attempt, chunks: [summary] }]);
  await write(attempt);
  const other = getScopeV34(models[1].id);
  await store.write(store.begin(other), [{ ...attempt, chunks: [{ ...summary, chunkText: 'Other' }] }]);
  assert.equal(db.prepare('SELECT * FROM item_models').all().length, 3);
  const stats = await store.getStats();
  assert.equal(stats.totalChunks, 4);
  assert.equal(stats.indexedPapers, 1);
  assert.equal(stats.chunksWithLocation, 1);
  assert.deepEqual(stats.coverage, { covered: 1, total: 1 });
  assert.equal(await store.countIndexedItemsWithDocumentText(scope.modelId), 1);
  assert.equal((await store.getIndexStatusByIdentity([personal])).get('user|PAPER001')?.chunkCount, 3);
  assert.deepEqual((await store.getPerModelStats()).map(s => s.chunks).sort(), [1, 3]);
  assert.equal((await store.getAllCached()).length, 3);
  const pairs = [{ itemPk: 1, chunkIndex: 0 }, { itemPk: 1, chunkIndex: 1 }];
  assert.deepEqual([...(await store.getChunkTexts(pairs, other.modelId)).values()], ['Other']);
  assert.deepEqual([...(await store.getChunkTextsContaining([1], ['%_'])).values()], ['25%_text']);
  assert.equal((await store.getChunkTextsContaining([1], ['_%'])).size, 0);
  z.prefs.set('zotseek.indexNotes', false);
  assert.equal((await store.getAllCached()).length, 2);
  assert.deepEqual(await store.getCoverage(scope.modelId), { covered: 0, total: 1 });
  z.prefs.set('zotseek.indexingMode', 'intermediate');
  assert.equal(getScopeV34().mode, 'abstract', 'unsupported mode must not enable PDF processing');
  assert.equal((await store.getAllCached()).length, 1);
  z.prefs.set('zotseek.indexingMode', 'abstract');
  assert.equal((await store.getAllCached()).length, 1);
  assert.equal((await store.getChunkTexts(pairs)).size, 1);
  assert.equal((await store.getItemChunksByIdentity('user', personal.itemKey)).length, 1);
  assert.deepEqual(await store.excludedSources(narrow, [personal]), new Set(['pdf', 'note']));
  assert.equal(await store.needsReduction(narrow, [personal]), true);
  assert.equal(await store.reduce(store.begin({ ...narrow, kind: 'automatic' }), personal), 'deferred');
  assert.equal(await store.reduce(store.begin({ ...narrow, confirmReduction: true }), personal), 'reduced');
  assert.deepEqual(await store.getCoverage(scope.modelId), { covered: 1, total: 1 });
  z.prefs.set('zotseek.indexingMode', 'full');
  z.prefs.set('zotseek.indexNotes', true);
  assert.equal((await store.getAllCached()).length, 1);
  assert.deepEqual(await store.getItemsMissingModel(scope.modelId), [personal]);
  assert.deepEqual(await store.getCoverage(other.modelId), { covered: 1, total: 1 });
});

test('a failed attempt is repairable, partial text remains searchable and verified empty proof expires', async t => {
  const { store, write, scope } = fixture(t);
  await write({ ...attempt, success: false, chunks: [] }, { ...attempt, ...group, success: false, chunks: [summary] });
  assert.equal(await store.countIndexedItems(scope.modelId), 0);
  assert.equal(await store.countIndexedItems(scope.modelId, true), 2);
  assert.equal(await store.isIndexed(11), false);
  assert.equal(await store.isIndexed(22), true);
  assert.equal((await store.getIndexStatusByIdentity([personal, group])).size, 0);
  assert.equal((await store.getAllCached()).length, 1);
  await write({ ...attempt, chunks: [] });
  assert.equal((await store.getStats()).coverage.covered, 1);
  assert.equal(await store.isIndexed(11), false);
  await store.reconnect();
  assert.equal((await store.getStats()).coverage.covered, 0);
});

test('live semantic search returns normalized, navigable PDF results and never exposes a revoked group', async t => {
  const { store, write, z, ids, db } = fixture(t);
  await write({ ...attempt, chunks: [summary] }, { ...attempt, ...group });
  const engine = new SearchEngine(undefined, store);
  const search = () => engine.search('document', { queryEmbedding: new Float32Array([0, 1]), minSimilarity: 0.9 });
  const [hit] = await search();
  assert.equal(hit.itemId, 22);
  assert.equal(hit.similarity, 1);
  assert.equal(hit.pageNumber, 5);
  assert.equal(hit.attachmentKey, pdf.attachmentKey);
  assert.equal(hit.chunkText, pdf.chunkText);
  assert.equal((await store.getAllCached(1)).length, 1);
  const previous = await store.getAllCached(2);
  assert.equal(previous.length, 3);
  assert.deepEqual(await store.getIndexedLibraryKeys([group.libraryKey]), new Set([group.libraryKey]));
  ids.delete('2/PAPER001');
  const scope = { complete: true };
  assert.equal((await store.getStats(scope)).totalPapers, 1);
  assert.equal(scope.complete, false);
  ids.set('2/PAPER001', 44);
  assert.equal((await search())[0].itemId, 44);
  assert.equal(previous[0].itemId, 22, 'a previous read must retain its original local ID');
  z.Groups.get = () => false;
  z.Libraries.getAll = () => [z.Libraries.get(1)];
  assert.deepEqual(await search(), []);
  assert.equal((await store.getChunkTexts([{ itemPk: 2, chunkIndex: 1 }])).size, 0);
  assert.equal((await store.getAllCached(2)).length, 0);
  assert.equal((await store.getStats()).totalPapers, 1);
  assert.equal(db.prepare('SELECT * FROM chunks').all().length, 4);
});

test('search generations reject stale reads after writes, rollbacks and external changes', async t => {
  const { store, write, db, scope } = fixture(t);
  await write(attempt);
  const revision = indexGeneration().value;
  await store.getAllCached(undefined, scope.modelId, revision);
  await assert.rejects(write({ ...attempt, contentHash: 'invalid', chunks: [{ ...summary, embedding: [1] }] }));
  await assert.rejects(store.getAllCached(undefined, scope.modelId, revision), IndexChangedError);
  assert.equal((await store.getAllCached()).length, 3);
  await store.notify(personal, 'pdf');
  assert.equal((await store.getCoverage(scope.modelId)).covered, 0);
  await write({ ...attempt, contentHash: 'next', chunks: [summary] });
  assert.equal((await store.getAllCached()).length, 1);
  const previous = indexGeneration().value;
  db.exec('DELETE FROM chunks');
  await assert.rejects(store.getAllCached(undefined, scope.modelId, previous), IndexChangedError);
  assert.deepEqual(await store.getAllCached(), []);
});

test('maintenance preserves ownership, foreign keys and other models', async t => {
  const { store, write, db } = fixture(t);
  await write(attempt);
  const other = getScopeV34(models[1].id);
  await store.write(store.begin(other), [attempt]);
  assert.equal(await store.deleteModelEmbeddings(other.modelId), 3);
  assert.equal((await store.getAllCached()).length, 3);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  await store.setMetadata('lastIndexDurationMs', '100');
  assert.equal(await store.getMetadata('lastIndexDurationMs'), '100');
  await assert.rejects(store.setMetadata('schema_version', '33'));
  assert.equal(await store.delete(11), true);
  assert.equal((await store.getStats()).totalChunks, 0);
  await store.clear();
  assert.equal(await store.getMetadata('lastIndexDurationMs'), null);
  assert.equal(await store.getMetadata('schema_version'), '34');
  assert.equal(await store.getMetadata('schema_owner'), 'zotseek-core');
  assert.ok(await store.getReclaimableBytes() >= 0);
  const { beforeBytes, afterBytes } = await store.compactDatabase();
  assert.ok(beforeBytes >= afterBytes && afterBytes > 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('large parent reads cross both SQL page and binding limits without losing passage identities', async t => {
  const { store, write, db, z } = fixture(t);
  const chunks = Array.from({ length: 521 }, (_, i) => ({ ...pdf, chunkText: 'PDF ' + i }));
  await write({ ...attempt, chunks }, { ...attempt, ...group, chunks: [summary] });
  const rows = await store.getAllCached();
  assert.equal(rows.length, 522);
  assert.equal(rows[520].chunkIndex, 520);
  assert.equal(rows[521].itemId, 22);
  const texts = await store.getChunkTexts(rows);
  assert.equal(texts.size, 522);
  assert.equal(texts.get('1:520'), 'PDF 520');
  assert.equal(texts.get('2:0'), summary.chunkText);
  db.exec('DELETE FROM chunks WHERE chunk_index > 0');
  assert.equal((await store.getAllCached()).length, 2, 'direct reads refresh after an external commit');
  z.prefs.set('zotseek.serverModels', JSON.stringify([{ ...models[0], dimensions: 5 }]));
  await assert.rejects(store.getAllCached(), /dimensions changed/);
});

test('deleted children resolve to accessible parents in their own library across models and modes', async t => {
  const { store, write, z, ids } = fixture(t);
  const html: Passage = { ...summary, sourceType: 'html', textSource: 'content', attachmentKey: 'HTML0001' };
  await write({ ...attempt, chunks: [summary, pdf, pdf, note] }, { ...attempt, ...group });
  await store.write(store.begin(getScopeV34(models[1].id)), [{ ...attempt, chunks: [summary, pdf, html] }]);
  z.prefs.set('zotseek.indexNotes', false);
  z.prefs.set('zotseek.indexingMode', 'abstract');
  assert.deepEqual(await store.deletedChildParents('user', 'PDF00001'), [{ ...personal, source: 'pdf' }]);
  assert.deepEqual(await store.deletedChildParents('user', 'HTML0001'), [{ ...personal, source: 'html' }]);
  assert.deepEqual(await store.deletedChildParents('user', 'NOTE0001'), [{ ...personal, source: 'note' }]);
  assert.deepEqual(await store.deletedChildParents('group:42', 'PDF00001'), [{ ...group, source: 'pdf' }]);
  assert.deepEqual(await store.deletedChildParents('group:42', 'HTML0001'), []);
  assert.deepEqual(await store.deletedChildParents('user', 'PAPER001'), []);
  assert.deepEqual(await store.deletedChildParents('user', 'UNKNOWN1'), []);
  ids.delete('2/PAPER001');
  assert.deepEqual(await store.deletedChildParents('group:42', 'NOTE0001'), []);
  z.Groups.get = () => false;
  assert.deepEqual(await store.deletedChildParents('group:42', 'PDF00001'), []);
});

test('repair candidates include incomplete rows and unmarked passages only for the target model and selection', async t => {
  const { store, write, db, scope, ids, z } = fixture(t);
  const other = getScopeV34(models[1].id);
  await store.write(store.begin(other), [{ ...attempt, ...group }]);
  await write({ ...attempt, chunks: [pdf] });
  db.exec("DELETE FROM item_models WHERE item_pk=(SELECT item_pk FROM items WHERE library_key='user')");
  z.prefs.set('zotseek.indexingMode', 'abstract');
  ids.delete('2/PAPER001');
  const read = { complete: true };
  assert.deepEqual(await store.listIndexedIdentities(scope.modelId, true, read), [personal]);
  assert.equal(await store.countIndexedItems(scope.modelId, true, read), 1);
  assert.ok(read.complete, 'a pending identity under a different model must not stall repair');
  assert.deepEqual(await store.listIndexedIdentities(scope.modelId, true, read, [group]), []);
  assert.deepEqual(await store.listIndexedIdentities(scope.modelId, true, read, [
    { ...personal, itemKey: 'UNKNOWN1' },
  ]), []);
  assert.ok(read.complete);
  assert.equal((await store.read(scope, [personal]))[0].hasHistory, false);
  ids.set('2/PAPER001', 22);
  await write({ ...attempt, ...group, success: false, chunks: [] });
  const [failed] = await store.read(scope, [group]);
  assert.ok(failed.hasHistory && failed.needsRetry && !failed.indexedAt && !failed.chunks.length);
  assert.equal(await store.countIndexedItems(scope.modelId, true), 2);
  assert.deepEqual(await store.listIndexedIdentities(scope.modelId, true, read, []), []);
  ids.delete('2/PAPER001');
  assert.deepEqual(await store.listIndexedIdentities(scope.modelId, true, read, [personal, personal]), [personal]);
  assert.ok(read.complete);
  assert.deepEqual(await store.listIndexedIdentities(scope.modelId, true, read), [personal]);
  assert.equal(read.complete, false);
  z.Groups.get = () => false;
  z.Libraries.getAll = () => [z.Libraries.get(1)];
  const current = { complete: true };
  assert.deepEqual(await store.listIndexedIdentities(scope.modelId, true, current), [personal]);
  assert.equal(current.complete, true);
});

test('malformed vectors do not poison healthy search, partial reads or the matching repair', async t => {
  const { store, write, db, scope } = fixture(t);
  await write(attempt);
  const passages = () => db.prepare('SELECT * FROM chunks ORDER BY chunk_index').all();
  const read = async () => (await store.read(scope, [personal]))[0];
  const expected = passages();
  const repair = () => store.begin({ ...scope, kind: 'repair' });
  for (const bad of ['bad', '!!!!!!!!!!!=', '[1,2]      =', Buffer.from(new Float32Array([NaN, 1]).buffer).toString('base64')]) {
    db.prepare("UPDATE chunks SET embedding=? WHERE source_type='pdf'").all(bad);
    const broken = await read();
    assert.equal(broken.covered, false);
    assert.deepEqual(broken.chunks.map(c => c.chunkIndex), [0, 2]);
    assert.deepEqual(broken.invalidVectors?.map(p => [p.sourceType, p.attachmentKey, p.pageNumber]),
      [['pdf', 'PDF00001', 5]]);
    assert.deepEqual((await store.getAllCached()).map(c => c.chunkIndex), [0, 2]);
    const before = passages();
    await store.write(repair(), [{ ...attempt, success: false, chunks: [] }]);
    assert.deepEqual(passages(), before, 'failed refresh keeps the original passages intact');
    assert.equal((await read()).needsRetry, true);
    assert.deepEqual(await store.commit(repair(), [attempt]), [{ outcome: 'success', inserted: 3 }]);
    assert.deepEqual(passages(), expected);
    assert.equal((await read()).covered, true);
    assert.equal((await store.getAllCached()).length, 3);
    assert.deepEqual(await store.write(repair(), [attempt]), ['unchanged']);
  }
});

test('the candidate cursor advances past an entirely unreadable page', async t => {
  const { store, write, db } = fixture(t);
  await write({ ...attempt, chunks: Array(512).fill(pdf) }, { ...attempt, ...group, chunks: [summary] });
  db.exec("UPDATE chunks SET embedding='malformed' WHERE source_type='pdf'");
  assert.deepEqual((await store.getAllCached()).map(c => c.itemId), [22]);
  assert.equal((await store.getItemChunksByIdentity('user', personal.itemKey)).length, 0);
  assert.equal(await store.isIndexedByIdentity('user', personal.itemKey), false);
  assert.equal(await store.isIndexedByIdentity('group:42', group.itemKey), true);
});

test('request facts count each resolved parent once, including N0, N1, N2, N4, N5, N6 and N7', async t => {
  const { store, scope, write, sql } = fixture(t);
  const selection = [personal, group, { ...personal }];
  const read = () => store.getRequestStatus(scope, selection);
  const empty = { tracked: false, indexedAt: null, searchable: false, covered: false,
    needsRetry: false, needsUpdate: false, wasTruncated: false };
  assert.deepEqual(await read(), [{ ...personal, ...empty }, { ...group, ...empty }]);
  assert.deepEqual(await store.getRequestStatus(scope, []), []);
  await write({ ...attempt, success: false, chunks: [] }, { ...attempt, ...group, success: false, chunks: [summary] });
  assert.deepEqual(await read(), [
    { ...personal, ...empty, tracked: true, needsRetry: true },
    { ...group, ...empty, tracked: true, needsRetry: true, searchable: true },
  ]);
  await write({ ...attempt, chunks: [] }, { ...attempt, ...group, wasTruncated: true });
  const verified = { ...empty, tracked: true, indexedAt: attempt.indexedAt, covered: true };
  sql.length = 0;
  assert.deepEqual(await read(), [{ ...personal, ...verified },
    { ...group, ...verified, searchable: true, wasTruncated: true }]);
  const other = getScopeV34(models[1].id);
  assert.deepEqual(await store.getRequestStatus(other, [group]), [{ ...group, ...empty, tracked: true }]);
  assert.deepEqual(await store.getRequestStatus({ ...scope, includeChildNotes: false }, selection), [
    { ...personal, ...empty, tracked: true }, { ...group, ...empty, tracked: true, searchable: true },
  ]);
  assert.ok(!sql.some(q => /embedding|chunk_text|page_number|\b(UPDATE|DELETE|INSERT)\b/i.test(q)));
  await store.notify(group, 'pdf');
  const stale = { ...group, ...verified, searchable: true, wasTruncated: true, needsUpdate: true, covered: false };
  assert.deepEqual((await read())[1], stale);
  await write({ ...attempt, ...group, success: false, chunks: [] });
  assert.deepEqual((await read())[1], { ...stale, needsRetry: true });
  await store.deleteItem(group.libraryKey, group.itemKey);
  assert.deepEqual((await read())[0], { ...personal, ...verified }, 'unrelated deletion retains empty-read evidence');
  await store.reconnect();
  assert.deepEqual((await read())[0], { ...personal, ...verified, covered: false }, 'T113 has no durable N5 proof');
});

test('T105–T108 check unresolved index keys only within the requested libraries or explicit selection', async t => {
  const { store, scope, write, z, ids, hooks } = fixture(t);
  await write(attempt, { ...attempt, ...group });
  const read = async (selection: typeof personal[], libraries?: string[]) => {
    const status = { complete: true };
    const rows = await store.getRequestStatus(scope, selection, status, libraries && new Set(libraries));
    return [status.complete, ...rows.map(r => r.libraryKey)];
  };
  hooks.after = async q => { if (q.includes('FROM items i')) ids.delete('2/PAPER001'); };
  assert.deepEqual(await read([personal, group]), [false, 'user']);
  hooks.after = async () => {};
  assert.deepEqual(await read([personal]), [true, 'user']);
  assert.deepEqual(await read([personal, group], ['user']), [true, 'user']);
  assert.deepEqual(await read([personal], ['user', group.libraryKey]), [false, 'user']);
  assert.deepEqual(await read([], [group.libraryKey]), [false]);
  ids.set('2/PAPER001', 22);
  assert.deepEqual(await read([personal], ['user', group.libraryKey]), [true, 'user']);
  assert.deepEqual(await read([group], [group.libraryKey]), [true, group.libraryKey]);
  z.Groups.get = () => false;
  z.Libraries.getAll = () => [z.Libraries.get(1)];
  assert.deepEqual(await read([personal, group], ['user', group.libraryKey]), [true, 'user']);
});

test('large explicit selections batch stable keys, whole libraries read the index once', async t => {
  const { store, scope, write, ids, sql } = fixture(t);
  const selected = Array.from({ length: 400 }, (_, i) => {
    const itemKey = 'NEW' + String(i).padStart(5, '0');
    ids.set('1/' + itemKey, i + 100);
    return { libraryKey: 'user', itemKey };
  });
  await write(attempt);
  selected.push(personal, selected[0]);
  const queries = () => sql.filter(q => q.includes('FROM items i')).length;
  sql.length = 0;
  const rows = await store.getRequestStatus(scope, selected);
  assert.equal(queries(), 2);
  assert.equal(rows.length, 401);
  assert.deepEqual(rows.filter(r => r.tracked).map(r => r.itemKey), [personal.itemKey]);
  sql.length = 0;
  assert.deepEqual(await store.getRequestStatus(scope, selected, { complete: true }, new Set(['user'])), rows);
  assert.equal(queries(), 1);
});

test('search and single reads exclude known bad vectors by model and applicable source until repaired', async t => {
  const { store, scope, write, db, sql } = fixture(t);
  const other = getScopeV34(models[1].id);
  const abstract = { ...scope, mode: 'abstract' as const, includeChildNotes: false };
  await store.write(store.begin(abstract), [{ ...attempt, chunks: [summary] }]);
  await write(attempt, { ...attempt, ...group, chunks: [pdf] });
  await store.write(store.begin(other), [attempt]);
  db.exec("UPDATE chunks SET embedding='bad' WHERE model_pk=1 AND source_type!='note'");
  const facts = async (request = scope) => (await store.getRequestStatus(request, [personal, group]))
    .map(r => [r.searchable, r.covered]);
  assert.deepEqual(await facts(), [[true, true], [true, true]], 'no vector decoding on a cold status read');
  await store.getAllCached(1);
  assert.deepEqual(await facts(), [[true, false], [true, true]]);
  assert.deepEqual(await facts(abstract), [[false, false], [false, false]]);
  assert.deepEqual(await facts({ ...scope, includeChildNotes: false }), [[false, false], [true, false]]);
  await store.read(scope, [group]);
  await store.read(scope, [personal]);
  sql.length = 0;
  assert.deepEqual(await facts(), [[true, false], [false, false]], 'the same bad passage is counted once');
  assert.deepEqual(await facts(other), [[true, true], [false, false]]);
  assert.ok(!sql.some(q => /embedding|chunk_text/i.test(q)));
  assert.deepEqual(await store.getCoverage(scope.modelId), { covered: 2, total: 2 }, 'legacy local coverage');
  await store.deleteModelEmbeddings(other.modelId);
  await write({ ...attempt, ...group, success: false, chunks: [] });
  assert.deepEqual(await facts(), [[true, false], [false, false]]);
  await store.write(store.begin({ ...scope, kind: 'repair' }), [attempt]);
  assert.deepEqual(await facts(), [[true, true], [false, false]], 'repair affects one parent');
  await store.write(store.begin({ ...scope, kind: 'repair' }), [{ ...attempt, ...group, chunks: [pdf] }]);
  assert.deepEqual(await facts(), [[true, true], [true, true]]);
});

test('confirmed source removal forgets only the corresponding bad passage', async t => {
  const { store, scope, write, db } = fixture(t);
  await write({ ...attempt, chunks: [pdf, { ...pdf, attachmentKey: 'PDF00002' }, note] });
  db.exec("UPDATE chunks SET embedding='bad' WHERE attachment_key='PDF00001' OR source_type='note'");
  await store.read(scope, [personal]);
  const narrow = { ...scope, includeChildNotes: false };
  await store.reduce(store.begin({ ...narrow, confirmReduction: true }), personal);
  await store.write(store.begin(narrow), [{ ...attempt, success: false, chunks: [],
    removedSources: [{ sourceType: 'pdf', key: 'PDF00001' }] }]);
  const [row] = await store.getRequestStatus(scope, [personal]);
  assert.ok(row.searchable && !row.covered, 'remaining PDF can still be searched');
});
