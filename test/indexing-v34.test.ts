import { installZoteroStub } from './helpers/zotero-stub';
import { installAccessibleItems } from './helpers/accessible-items';
import { database } from './helpers/index-v34';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine, type IndexingOptions } from '../src/core/indexing-engine';
import { decideItem, freezeRequest, ReductionDeclined } from '../src/core/indexing-v34';
import { VectorStoreV34 } from '../src/core/vector-store-v34';
import { readSources } from '../src/core/sources-v34';
import { runIndexRepair } from '../src/core/index-repair';
import { PENDING_REPAIR_SCOPE } from '../src/core/indexing-resume';
import { autoIndexManager } from '../src/core/auto-index-manager';
import { ServerInputError } from '../src/core/server-embedding-client';
import { countFilters, countRequest, selectedParents } from '../src/core/index-counts';
import { columnValue } from '../src/ui/item-tree-column';

const logger = { info() {}, warn() {}, debug() {} };
const model = { id: 'server:local', label: 'local', baseUrl: 'http://localhost', serverModelName: 'local',
  dimensions: 2, queryPrefix: '', docPrefix: '' };
const id = { libraryKey: 'user', itemKey: 'PAPER001' };

function fixture(t: TestContext) {
  const z = installZoteroStub({
    'zotseek.serverModels': JSON.stringify([model]), 'zotseek.embeddingModel': model.id,
    'zotseek.indexingMode': 'abstract', 'zotseek.indexNotes': true, 'zotseek.autoIndex': false,
  });
  installAccessibleItems(z, new Map([['1/' + id.itemKey, 1]]));
  const file = database(t);
  const store = new VectorStoreV34(file.open);
  t.after(() => store.shutdown());
  const parent = {
    id: 1, libraryID: 1, key: id.itemKey, title: 'Title '.repeat(60), abstract: 'Original abstract',
    notes: [2, 3], attachments: [4], isRegularItem: () => true, isNote: () => false, isAttachment: () => false,
    getDisplayTitle() { return this.title; }, getField() { return this.abstract; },
    getNotes() { return this.notes; }, getTags() { return []; }, getAttachments() { return this.attachments; },
  };
  const notes = [2, 3].map(id => ({
    id, key: 'NOTE000' + id, libraryID: 1, parentID: 1, text: 'Child ' + id, readable: true,
    isNote: () => true, getNote() { if (!this.readable) throw Error('unreadable'); return this.text; },
  }));
  const pdf = { id: 4, key: 'MAIN0001', libraryID: 1, parentID: 1, online: false, isAttachment: () => true,
    isPDFAttachment: () => true, fileExists() { return this.online; } };
  const all = [parent, ...notes, pdf];
  z.Items.get = (n: number) => all[n - 1];
  z.Items.getAsync = async (n: number) => z.Items.get(n);
  z.Fulltext = { getPages: async () => ({ total: 2 }) };
  const state = { reject: '', during: async () => {}, inputs: [] as string[], pdfReads: 0 };
  z.PDFWorker = { async getFullText(_n: number, [page]: number[]) {
    state.pdfReads++;
    return { text: 'Article page number ' + page };
  } };
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => model.id, async setModel() {}, isServerBacked: () => true,
    async embed() { throw Error('unexpected worker'); },
    async embedDocuments(texts) {
      await state.during();
      if (state.reject && texts.some(text => text.includes(state.reject))) throw new ServerInputError(400);
      state.inputs.push(...texts);
      return texts.map(text => [text.length, 1]);
    },
  });
  const request = () => freezeRequest(model.id);
  const read = async (scope = request()) => (await store.read(scope, [id]))[0];
  const run = (options: Partial<IndexingOptions> = {}) => engine.run(() =>
    engine.process(store, logger, [parent], model.id, { kind: 'bulk', request: request(), ...options }, () => {}));
  const repair = () => engine.run(() => runIndexRepair({
    store, logger, modelId: model.id, items: [parent],
  }, () => {}, engine));
  return { ...file, z, state, store, parent, notes, pdf, run, read, request, repair, engine };
}

test('#232 the column follows verified request history and keeps a cause only for this session', async t => {
  const { parent, request, store, run, z, pdf, state, sql } = fixture(t);
  const get = async (scope = request()) => {
    sql.length = 0;
    const [row] = await store.getRequestStatus(scope, [id], { complete: true, forColumn: true });
    assert.ok(!sql.some(q => /embedding|chunk_text|\b(UPDATE|DELETE|INSERT)\b/i.test(q)));
    return { value: columnValue(row, parent, scope), problem: row.column?.problem };
  };
  z.prefs.set('zotseek.indexNotes', false);
  assert.equal((await get()).value, 'N0');
  await run();
  assert.equal((await get()).value, 'N3');
  const summary = request();
  z.prefs.set('zotseek.indexNotes', true);
  assert.equal((await get()).value, 'N6-searchable', 'T43');
  await run();
  z.prefs.set('zotseek.indexingMode', 'full');
  assert.equal((await get()).value, 'N6-searchable', 'T35');
  assert.equal((await get({ ...request(), modelId: 'other' })).value, 'N0');
  assert.equal(state.pdfReads, 0);
  await run();
  const missing = { sourceType: 'pdf', reason: 'missing' };
  assert.deepEqual(await get(), { value: 'N2', problem: missing });
  assert.equal((await get(summary)).problem, undefined);
  await store.reconnect();
  assert.deepEqual(await get(), { value: 'N2', problem: undefined });
  await run();
  assert.deepEqual(await get(), { value: 'N2', problem: missing });
  pdf.online = true;
  await run();
  assert.deepEqual(await get(), { value: 'N3', problem: undefined });
  parent.title = 'New title without a notification';
  assert.equal((await get()).value, 'N6-searchable');
  pdf.online = false;
  await run();
  assert.deepEqual(await get(), { value: 'N7-searchable', problem: missing });
  await store.reconnect();
  assert.deepEqual(await get(), { value: 'N7-searchable', problem: undefined });
  pdf.online = true;
  await run();
  assert.deepEqual(await get(), { value: 'N3', problem: undefined });
});

test('T98–T100 retain the earlier display without recording success for an unverified extension', async t => {
  const { parent, request, store, run, z, db } = fixture(t);
  parent.attachments = [];
  parent.notes = [];
  z.prefs.set('zotseek.indexNotes', false);
  await run();
  const check = async () => {
    const scope = request();
    const [row] = await store.getRequestStatus(scope, [id], { complete: true, forColumn: true });
    assert.equal(row.covered, false);
    assert.equal(row.indexedAt, null);
    return columnValue(row, parent, scope);
  };
  z.prefs.set('zotseek.indexingMode', 'full');
  assert.equal(await check(), 'N3-previous');
  z.prefs.set('zotseek.indexNotes', true);
  await store.reconnect();
  assert.equal(await check(), 'N3-previous');
  assert.equal(db.prepare('SELECT * FROM item_models').all().length, 1);
  parent.notes = [99];
  assert.equal(await check(), 'UNKNOWN', 'unresolved child');
  parent.notes = [2];
  assert.equal(await check(), 'N6-searchable');
  parent.notes = [];
  await run();
  assert.equal(db.prepare('SELECT * FROM item_models').all().length, 2);
  const [verified] = await store.getRequestStatus(request(), [id], { complete: true, forColumn: true });
  assert.equal(columnValue(verified, parent, request()), 'N3');
});

test('#231 model completion rechecks known invalid vectors despite the same source fingerprint', async t => {
  const { parent, read, run, request, store, db, state } = fixture(t);
  assert.equal((await run()).recorded, 1);
  const stored = (await store.getStats()).totalChunks;
  assert.ok(stored > 1);
  const plan = () => countRequest(store, request(), selectedParents([parent as any]), countFilters());
  const status = async () => columnValue((await store.getRequestStatus(request(), [id],
    { complete: true, forColumn: true }))[0], parent, request());
  let changes = 0;
  const unsubscribe = store.watchStatusEvidence(() => changes++);
  t.after(() => unsubscribe());
  assert.equal(await status(), 'N3');
  db.exec("UPDATE chunks SET embedding='invalid' WHERE source_type='note'");
  await store.getAllCached();
  assert.ok(changes > 0);
  assert.equal(await status(), 'UNKNOWN');
  const partial = await plan();
  assert.deepEqual(partial.targets, [parent]);
  assert.equal(partial.counts.searchable, 1);
  assert.equal(partial.counts.covered, 0);
  state.inputs.length = 0;
  assert.equal((await run({ kind: 'model' })).recorded, 1);
  assert.equal(state.inputs.length, 2, 'only the two notes need new vectors');
  assert.equal((await plan()).counts.remaining, 0);
  db.exec("UPDATE chunks SET embedding='invalid'");
  assert.equal((await store.getAllCached()).length, 0);
  assert.equal((await plan()).counts.ready, false);
  assert.equal(await status(), 'UNKNOWN');
  assert.equal((await store.getStats()).totalChunks, stored);
  assert.equal((await run({ kind: 'repair' })).recorded, 1);
  assert.equal((await read()).chunks.length, stored);
  assert.equal((await plan()).counts.ready, true);
  assert.equal(await status(), 'N3');
});

test('T92/T128 use the same decision before embedding and on SQLite, T96 detects a missing passage', async t => {
  const { parent, read, run, request, state, sql, db, repair, z, pdf } = fixture(t);
  pdf.online = true;
  z.prefs.set('zotseek.indexingMode', 'full');
  assert.equal((await run()).recorded, 1);
  const first = await read();
  assert.ok(first.covered && first.chunks.length > 3);
  const sources = await readSources(parent, request(), first);
  assert.equal(decideItem(first, sources, false), 'unchanged');
  for (const change of [{ needsRetry: true }, { needsUpdate: true }, { chunks: [] }, { contentHash: 'old' }]) {
    assert.equal(decideItem({ ...first, ...change }, sources, false), 'replace');
  }
  assert.equal(decideItem(first, sources, true), 'replace');
  assert.equal(decideItem(first, { ...sources, success: false }, false), 'retain');
  assert.equal(decideItem({ ...first, indexedAt: null }, { ...sources, success: false }, false), 'partial');
  state.inputs.length = sql.length = 0;
  assert.equal((await run()).unchanged, 1);
  assert.deepEqual(state.inputs, []);
  assert.equal(sql.some(s => /^\s*(INSERT|UPDATE|DELETE)/i.test(s)), false);
  assert.equal((await read()).indexedAt, first.indexedAt);
  parent.title += 'Changed after character 200';
  await run();
  assert.notEqual((await read()).contentHash, first.contentHash);
  assert.equal((await run()).unchanged, 1);
  db.exec("DELETE FROM chunks WHERE note_key='NOTE0003'");
  assert.equal((await run()).unchanged, 1);
  const { summary } = await repair();
  assert.equal(summary.reasons['chunk-count-differs'], 1);
  assert.ok((await read()).chunks.some(p => p.noteKey === 'NOTE0003'));
});

test('T101 keeps a verified title and links through read and embedding failures, T77 removes only confirmed keys', async t => {
  const { parent, read, run, notes, state, store, request } = fixture(t);
  const diagnosis = async () => (await store.getRequestStatus(request(), [id],
    { complete: true, forColumn: true }))[0].column?.problem;
  await run();
  const first = await read();
  parent.title = 'Revised title';
  notes[0].readable = false;
  await run();
  assert.deepEqual(await diagnosis(), { sourceType: 'note', reason: 'unreadable' });
  await store.reconnect();
  assert.equal(await diagnosis(), undefined);
  const retained = await read();
  assert.deepEqual(retained, { ...first, covered: false, needsRetry: true });
  notes[0].readable = true;
  state.reject = 'Rejected text';
  notes[0].text = state.reject;
  assert.equal((await run()).failed, 1);
  assert.deepEqual(await diagnosis(), { sourceType: 'note', reason: 'embedding' });
  assert.deepEqual(await read(), retained);
  parent.notes = [2];
  await run();
  const partial = await read();
  assert.equal(partial.indexedAt, first.indexedAt);
  assert.equal(partial.title, first.title);
  assert.deepEqual(partial.chunks.map(c => c.noteKey), [undefined, 'NOTE0002']);
  state.reject = '';
  await run();
  assert.equal((await read()).title, parent.title);
  assert.equal((await read()).covered, true);
  assert.equal(await diagnosis(), undefined);
});

test('#220 Summary can recover a note without waiting for Full text. T104 preserves the surviving key', async t => {
  const { run, read, request, state, z, parent, pdf } = fixture(t);
  state.reject = 'Child 3';
  const narrow = request();
  assert.equal((await run()).recorded, 0);
  assert.equal((await read()).needsRetry, true);
  z.prefs.set('zotseek.indexingMode', 'full');
  state.reject = '';
  const full = request();
  await run();
  assert.equal((await read()).needsRetry, true);
  await run({ kind: 'model', request: narrow });
  assert.equal((await read(narrow)).covered, true);
  assert.equal((await read(full)).needsRetry, true);
  pdf.online = true;
  await run();
  assert.equal((await read(full)).covered, true);
  parent.notes = [3];
  await run({ kind: 'backfill' });
  assert.deepEqual((await read()).chunks.filter(c => c.noteKey).map(c => c.noteKey), ['NOTE0003']);
});

test('preference changes filter immediately. Auto defers and manual refusal preserves every passage', async t => {
  const { run, request, read, store, z, db } = fixture(t);
  const wide = request();
  await run();
  z.prefs.set('zotseek.indexNotes', false);
  assert.equal((await store.getAllCached()).length, 1);
  assert.equal((await run({ kind: 'auto', confirmReduction: () => assert.fail("Unexpected confirmation") })).deferred, 1);
  await assert.rejects(run({ confirmReduction: () => false }), ReductionDeclined);
  assert.equal((await read(wide)).covered, true);
  await run({ confirmReduction: types => { assert.deepEqual([...types], ['note']); return true; } });
  assert.equal((await read(wide)).needsUpdate, true);
  assert.equal((await read()).covered, true);
  assert.equal(db.prepare("SELECT * FROM chunks WHERE source_type='note'").all().length, 0);
});

test('T88 pins the request, keeps a concurrent notification and never commits after cancellation', async t => {
  const { run, read, request, z, store, state, parent } = fixture(t);
  const scope = request();
  state.during = async () => {
    z.prefs.set('zotseek.indexNotes', false);
    await store.notify(id, 'note');
  };
  await run();
  const before = await read(scope);
  assert.equal(before.needsUpdate, true);
  assert.equal(before.chunks.filter(c => c.noteKey).length, 2);
  state.during = async () => {};
  parent.title = 'Uncommitted';
  let cancel = false;
  await assert.rejects(run({ request: scope, onSaving: () => { cancel = true; },
    async checkpoint() { if (cancel) throw Error('cancel'); } }), /cancel/);
  assert.deepEqual(await read(scope), before);
  await run({ request: scope });
  assert.equal((await read(scope)).covered, true);
});

test('a relevant notification marks only affected requests while automation is off', async t => {
  const { z, store, run, request, read } = fixture(t);
  const narrow = request();
  await run();
  z.prefs.set('zotseek.indexingMode', 'full');
  await run();
  let listener!: { notify(event: string, type: string, ids: number[], data: unknown): Promise<void> };
  z.Notifier = { registerObserver(value: typeof listener) { listener = value; return 'test'; }, unregisterObserver() {} };
  autoIndexManager.setVectorStore(store);
  autoIndexManager.start();
  t.after(() => autoIndexManager.stop());
  await listener.notify('modify', 'item', [1], { 1: {} });
  await listener.notify('modify', 'item', [1], { 1: { changed: { tags: [] } } });
  assert.equal((await read(narrow)).needsUpdate, false);
  await listener.notify('modify', 'item', [4], {});
  assert.equal((await read()).needsUpdate, true);
  assert.equal((await read(narrow)).needsUpdate, false);
  await listener.notify('modify', 'item', [2], {});
  assert.equal((await read(narrow)).needsUpdate, true);
  await run({ request: narrow });
  await listener.notify('delete', 'item', [2], { 2: { libraryID: 1, key: 'NOTE0002' } });
  assert.equal((await read(narrow)).needsUpdate, true);
  assert.equal(autoIndexManager.getStatus().pending, 0);
});

test('#253 metadata edits preserve success, title edits invalidate all models and manual indexing clears one', async t => {
  const { z, store, parent, run, read, request, state } = fixture(t);
  const second = { ...request(), modelId: 'other' };
  await run();
  const first = await read();
  await store.commit(store.begin(second), [{ ...id, title: parent.title, abstract: parent.abstract,
    indexedAt: first.indexedAt!, contentHash: first.contentHash!, success: true, chunks: first.chunks }]);
  let listener!: { notify(event: string, type: string, ids: number[], data: unknown): Promise<void> };
  z.Notifier = { registerObserver(value: typeof listener) { listener = value; return 'test'; }, unregisterObserver() {} };
  autoIndexManager.setVectorStore(store);
  autoIndexManager.start();
  t.after(() => autoIndexManager.stop());
  const modify = (fields: object) => listener.notify('modify', 'item', [parent.id], { 1: { changed: { fields } } });
  state.inputs.length = 0;
  await modify({ DOI: '10.1234/metadata' });
  await modify({ itemTypeID: 2 });
  await store.reconnect();
  assert.equal((await read()).covered, true);
  assert.equal((await read(second)).covered, true);
  assert.equal((await run()).unchanged, 1);
  assert.deepEqual(state.inputs, []);
  assert.equal((await read()).indexedAt, first.indexedAt);
  parent.title = 'Revised title';
  await modify({ title: first.title });
  await store.reconnect();
  assert.equal((await read()).needsUpdate, true);
  assert.equal((await read(second)).needsUpdate, true);
  assert.equal((await run()).recorded, 1);
  assert.equal((await read()).title, parent.title);
  assert.equal((await read()).covered, true);
  assert.equal((await read(second)).needsUpdate, true);
  parent.abstract = 'Revised abstract';
  await modify({ abstractNote: first.abstract });
  assert.equal((await read()).needsUpdate, true);
});

test('T65 a recovered page survives a different embedding failure exactly once', async t => {
  const { z, pdf, state, run, read, store } = fixture(t);
  z.prefs.set('zotseek.indexingMode', 'full');
  z.prefs.set('zotseek.indexNotes', false);
  pdf.online = true;
  let readable = false;
  z.Fulltext.getPages = async () => ({ total: 3 });
  z.PDFWorker.getFullText = async (_id: number, [page]: number[]) => {
    if (page === 1 && !readable) throw Error('Missing second page');
    return { text: 'Article page number ' + page };
  };
  state.reject = 'Article page number 2';
  const links = async () => (await read()).chunks.filter(c => c.attachmentKey)
    .map(c => [c.attachmentKey, c.pageNumber]);
  await run();
  assert.deepEqual(await links(), [[pdf.key, 1]]);
  readable = true;
  const progress = await run();
  assert.deepEqual([progress.chunks, progress.failed, progress.recorded], [1, 1, 0]);
  await store.reconnect();
  assert.equal((await run()).chunks, 0);
  assert.deepEqual(await links(), [[pdf.key, 1], [pdf.key, 2]]);
  const partial = await read();
  assert.deepEqual([partial.needsRetry, partial.indexedAt, partial.contentHash], [true, null, null]);
  state.reject = '';
  await run();
  assert.equal((await read()).covered, true);
  assert.deepEqual(await links(), [[pdf.key, 1], [pdf.key, 2], [pdf.key, 3]]);
});

test('T78 an unresolved child key cannot authorize removal or a split refresh', async t => {
  const { z, pdf, parent, notes, run, read, store } = fixture(t);
  z.prefs.set('zotseek.indexingMode', 'full');
  pdf.online = true;
  await run();
  const verified = await read();
  const key = notes[0].key;
  assert.ok(verified.chunks.some(c => c.noteKey === key));
  notes[0].key = '';
  parent.title = 'Revised title';
  await run();
  await store.reconnect();
  assert.deepEqual(await read(), { ...verified, covered: false, needsRetry: true });
  notes[0].key = key;
  await run();
  const fixed = await read();
  assert.equal(fixed.title, parent.title);
  assert.equal(fixed.covered, true);
  assert.equal(fixed.chunks.filter(c => c.noteKey === key).length, 1);
});

test('a repeated partial pass reports zero new passages and no new successful item', async t => {
  const { z, run, state } = fixture(t);
  z.prefs.set('zotseek.indexingMode', 'full');
  assert.ok((await run()).chunks > 0);
  state.inputs.length = 0;
  const again = await run({ kind: 'auto' });
  assert.deepEqual([again.chunks, again.recorded, again.unchanged, again.failedTitles.length], [0, 0, 0, 1]);
  assert.deepEqual(state.inputs, []);
});

test('a legacy Intermediate preference cannot read or remove PDFs automatically', async t => {
  const { z, pdf, state, run, request, store } = fixture(t);
  pdf.online = true;
  z.prefs.set('zotseek.indexingMode', 'full');
  await run();
  state.pdfReads = 0;
  z.prefs.set('zotseek.indexingMode', 'intermediate');
  assert.equal(request().mode, 'abstract');
  assert.equal((await run({ kind: 'auto' })).deferred, 1);
  assert.equal(state.pdfReads, 0);
  assert.deepEqual(await store.excludedSources(request(), [id]), new Set(['pdf']));
});

test('#230 repairs equal-count text, physical pages and malformed vectors despite the same fingerprint', async t => {
  const { db, sql, z, pdf, state, run, read, repair } = fixture(t);
  pdf.online = true;
  z.prefs.set('zotseek.indexingMode', 'full');
  await run();
  const first = await read();
  db.exec(`UPDATE chunks SET page_number=20 WHERE page_number=2;
    UPDATE chunks SET chunk_text='damaged note' WHERE note_key='NOTE0002';
    UPDATE chunks SET embedding='AAAA' WHERE note_key='NOTE0003'`);
  assert.equal((await read()).contentHash, first.contentHash);
  const { summary, scopeComplete } = await repair();
  assert.equal(scopeComplete, false, 'a selection cannot certify the entire index');
  assert.equal(summary.repaired, 1);
  assert.equal(summary.chunksEmbedded, 2);
  assert.ok(summary.findings.some(f => f.reason === 'damagedPassage' &&
    f.source?.key === pdf.key && f.source.pages?.includes(2)));
  assert.ok(summary.findings.some(f => f.reason === 'damagedPassage' && f.source?.key === 'NOTE0002'));
  assert.ok(summary.findings.some(f => f.reason === 'rebuiltVector' && f.source?.key === 'NOTE0003'));
  const verified = await read();
  assert.deepEqual(verified.chunks, first.chunks);
  assert.equal(verified.contentHash, first.contentHash);
  state.inputs.length = sql.length = 0;
  assert.equal((await repair()).summary.untouched, 1);
  assert.equal((await run()).unchanged, 1);
  assert.deepEqual(state.inputs, []);
  assert.equal(sql.some(s => /^\s*(INSERT|UPDATE|DELETE)/i.test(s)), false);
  assert.equal((await read()).indexedAt, verified.indexedAt);
});

test('#230 T96 identifies one lost passage without blaming every later page', async t => {
  const { db, pdf, run, repair, z } = fixture(t);
  pdf.online = true;
  z.prefs.set('zotseek.indexingMode', 'full');
  await run();
  db.exec('DELETE FROM chunks WHERE page_number=1');
  const { summary } = await repair();
  assert.deepEqual(summary.findings.map(f => [f.reason, f.source?.key, f.source?.pages]),
    [['missingPassage', pdf.key, [1]]]);
});

test('#230 T101 distinguishes an unavailable PDF, rejected note and confirmed note deletion', async t => {
  const { z, pdf, notes, parent, state, run, read, repair, db } = fixture(t);
  z.prefs.set('zotseek.indexingMode', 'full');
  pdf.online = true;
  await run();
  const first = await read();
  pdf.online = false;
  parent.title = 'Revised parent';
  const unavailable = await repair();
  assert.ok(unavailable.summary.findings.some(f => f.reason === 'missing' && f.source?.key === pdf.key));
  assert.equal(unavailable.summary.retryLater, 1);
  assert.equal(unavailable.summary.keptUnreachable, 1);
  assert.deepEqual((await read()).chunks, first.chunks);
  pdf.online = true;
  notes[0].text = state.reject = 'unembeddable';
  const rejected = await repair();
  assert.ok(rejected.summary.findings.some(f => f.reason === 'embedding' && f.source?.key === notes[0].key));
  assert.equal(rejected.summary.skippedUnreadable, 0);
  assert.equal(rejected.summary.repaired, 0);
  assert.equal((await read()).indexedAt, first.indexedAt);
  assert.equal((await read()).title, first.title);
  parent.notes = [3];
  const fixed = await repair();
  assert.ok(fixed.summary.findings.some(f => f.reason === 'removed' && f.source?.key === notes[0].key));
  assert.equal((await read()).title, parent.title);
  assert.deepEqual((await read()).chunks.filter(c => c.noteKey).map(c => c.noteKey), [notes[1].key]);
  assert.equal(z.prefs.has(PENDING_REPAIR_SCOPE), false);
  assert.equal(JSON.stringify([...z.prefs]).includes(state.reject), false);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test('#230 unknown history, truncation and first coverage are separate from an unreadable refresh', async t => {
  const { db, run, repair, read, z, pdf } = fixture(t);
  await run();
  db.exec('DELETE FROM item_models');
  const unknown = await repair();
  assert.deepEqual(unknown.summary.findings.map(f => f.reason), ['history']);
  z.prefs.set('zotseek.indexingMode', 'full');
  const partial = await repair();
  assert.ok(partial.summary.findings.some(f => f.reason === 'partial'));
  assert.equal((await read()).indexedAt, null);
  pdf.online = true;
  z.prefs.set('zotseek.maxChunksPerPaper', 1);
  const limited = await repair();
  assert.ok(limited.summary.findings.some(f => f.reason === 'limited' && f.source?.key === pdf.key));
  assert.equal(limited.summary.retryLater, 0);
  assert.equal((await read()).wasTruncated, true);
});

test('#230 suspends when note access changes during PDF reading and retries only after authorization', async t => {
  const { z, store, engine, pdf, notes, run, read, request } = fixture(t);
  pdf.online = true;
  await run();
  z.prefs.set('zotseek.indexingMode', 'full');
  const full = request();
  let noteReads = 0;
  notes[0].getNote = () => { noteReads++; return notes[0].text; };
  z.PDFWorker.getFullText = async () => {
    z.prefs.set('zotseek.indexNotes', false);
    return { text: 'page' };
  };
  const whole = () => engine.run(() => runIndexRepair({ store, modelId: model.id, logger, request: full },
    () => {}, engine));
  const result = await whole();
  assert.equal(result.stopped, 'notes');
  assert.equal(noteReads, 0);
  assert.equal((await read(full)).hasHistory, false);
  assert.deepEqual(JSON.parse(String(z.prefs.get(PENDING_REPAIR_SCOPE))),
    { type: 'repair', modelId: model.id, mode: 'full', includeChildNotes: true });
  z.prefs.set('zotseek.indexNotes', true);
  z.PDFWorker.getFullText = async () => ({ text: 'page' });
  assert.equal((await whole()).scopeComplete, true);
  assert.equal(noteReads, 1);
  assert.equal(z.prefs.has(PENDING_REPAIR_SCOPE), false);
});

test('#230 T88 reports a newer change as pending after a successful repair checkpoint', async t => {
  const { state, store, parent, run, read, repair } = fixture(t);
  await run();
  parent.title += ' an edit';
  state.during = () => store.notify(id, 'summary');
  const { summary } = await repair();
  assert.equal(summary.pending, 1);
  assert.ok(summary.findings.some(f => f.reason === 'concurrent'));
  assert.equal((await read()).needsUpdate, true);
});
