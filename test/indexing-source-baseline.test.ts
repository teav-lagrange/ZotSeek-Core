import { openTestStore } from './helpers/sqlite-db';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine } from './helpers/v33/indexing-engine';
import { runIndexRepair } from './helpers/v33/index-repair';
import { getActiveModelId } from '../src/core/model-registry';
import { ServerInputError } from '../src/core/server-embedding-client';
import type { PaperEmbedding } from '../src/core/storage-types';
import { runBulkIndex } from '../src/ui/bulk-index-controller';

// Characterize alpha-9 for #219. The v0.8 targets are separate from these v33 observations.
const text = (marker: string) => marker + ' Pollinators visited the same orchard in two consecutive seasons. '.repeat(10);

function checkPages(rows: PaperEmbedding[], key: string, expected: number[]) {
  const body = rows.filter(r => r.textSource !== 'summary');
  assert.ok(body.every(r => r.attachmentKey === key));
  assert.deepEqual([...new Set(body.map(r => r.pageNumber))], expected);
}

function paper(id: number, attachments: number[], notes: number[] = []) {
  return {
    id, key: 'PARENT0' + id, libraryID: 1, getDisplayTitle: () => 'Pollinator survey',
    getField: () => 'Two independent surveys of pollinator activity in the same orchard.',
    isRegularItem: () => true, getTags: () => [], getAttachments: () => attachments, getNotes: () => notes,
  };
}

function attachment(id: number, pdf: boolean, cached = '') {
  return {
    id, key: 'SOURCE0' + id, libraryID: 1, parentID: 1, cached, reads: 0, online: true,
    isAttachment: () => true, isPDFAttachment: () => pdf, isSnapshotAttachment: () => !pdf,
    async fileExists() { return this.online; },
    get attachmentText() { this.reads++; return this.cached; },
  };
}

async function fixture(t: TestContext, items: ReturnType<typeof paper>[], files: ReturnType<typeof attachment>[],
  mode: 'abstract' | 'full' = 'full') {
  const { store, secondStore, db, zotero: z } = await openTestStore({
    'zotseek.indexingMode': mode, 'zotseek.indexNotes': true,
  });
  t.after(() => db.close());
  const note = {
    id: 5, key: 'NOTE0005', reads: 0,
    getNote() { this.reads++; return '<p>ChildMarker: additional orchard observations.</p>'; },
  };
  const records = [...items, ...files, note];
  for (const row of records) z.itemIds.set('1/' + row.key, row.id);
  z.Libraries.get = () => ({ libraryType: 'user' });
  z.getMainWindow = () => ({});
  z.Items.get = (id: number) => records.find(row => row.id === id);
  z.Items.getAsync = async (id: number) => z.Items.get(id);
  z.Attachments = { LINK_MODE_LINKED_URL: 3 };
  const pdf = { knownCount: true, failSecond: false, reads: 0 };
  z.Fulltext = { getPages: async () => pdf.knownCount ? { total: 2 } : {} };
  z.PDFWorker = {
    async getFullText(id: number, [page]: number[]) {
      pdf.reads++;
      if (page === 1 && pdf.failSecond) throw Error('Unreadable second page');
      return { text: text(id === 4 ? 'Supplement' : page ? 'Meadow' : 'Orchard') };
    },
  };
  const server = { rejectNote: false, inputs: 0 };
  const modelId = getActiveModelId();
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => modelId, isServerBacked: () => true,
    async embedDocuments(texts) {
      server.inputs += texts.length;
      if (server.rejectNote && texts.some(s => s.includes('ChildMarker'))) throw new ServerInputError(400);
      return texts.map(s => [s.length, 1]);
    },
    async embed() { throw Error('Unexpected local inference'); },
    async setModel() { throw Error('Unexpected model switch'); },
  });
  const logger = { info() {}, debug() {}, error() {}, warn() {} };
  const ctx = { ready: async () => store, logger, invalidate() {} };
  const update = () => runBulkIndex(ctx, items, { type: 'library', libraryId: 1 }, false, engine);
  const repair = () => engine.run(() => runIndexRepair({ store, modelId, logger, items }, ctx.invalidate, engine));
  // A second store reads the committed rows on the same connection.
  const reader = secondStore();
  const rows = (parent = items[0]) => reader.getItemChunksByIdentity('user', parent.key);
  const covered = () => reader.listIndexedIdentities(modelId);
  const counters = () => [pdf.reads, ...files.map(f => f.reads), server.inputs,
    db.prepare('SELECT total_changes() AS n').all()[0].n];
  const checkUnchanged = async (expectedNoteReads = 0) => {
    const before = counters();
    const noteReads = note.reads;
    assert.equal((await update()).status, 'unchanged');
    assert.deepEqual(counters(), before);
    assert.equal(note.reads - noteReads, expectedNoteReads);
  };
  return { update, repair, rows, covered, checkUnchanged, pdf, note, server, db };
}

test('#219 same title, independent PDF read and child note embedding failures (#220, #221)', async t => {
  const file = attachment(3, true);
  const first = paper(1, [file.id]), second = paper(2, [], [5]);
  const { pdf, note, server, update, repair, rows, covered, checkUnchanged } = await fixture(t, [first, second], [file]);
  pdf.failSecond = server.rejectNote = true;
  const initial = await update();
  assert.equal(initial.status, 'partial');
  assert.equal(initial.failedChunks, 1);
  assert.equal(initial.failedExtractions, 1);
  const saved = await rows(first);
  checkPages(saved, file.key, [1]);
  assert.deepEqual((await rows(second)).map(r => r.textSource), ['summary']);
  assert.deepEqual(await covered(), []);

  // Repair infers the requested sources from stored passages. The rejected note left no passage.
  server.rejectNote = false;
  const reads = note.reads;
  const { summary } = await repair();
  assert.equal(summary.keptUnreachable, 1);
  assert.equal(summary.repaired, 1);
  assert.equal(note.reads, reads);
  assert.deepEqual(await covered(), [{ libraryKey: 'user', itemKey: second.key }]);
  assert.deepEqual((await rows(second)).map(r => r.textSource), ['summary']);
  assert.deepEqual(await rows(first), saved);
  assert.equal((await update()).status, 'partial');
  assert.deepEqual(await covered(), [{ libraryKey: 'user', itemKey: second.key }]);
  const recovered = await rows(second);
  assert.deepEqual(recovered.filter(r => r.noteKey).map(r => r.noteKey), [note.key]);
  assert.deepEqual(await rows(first), saved);

  pdf.failSecond = false;
  assert.equal((await update()).status, 'completed');
  checkPages(await rows(first), file.key, [1, 2]);
  assert.deepEqual(await rows(second), recovered);
  assert.equal((await covered()).length, 2);
  await checkUnchanged(1);
});

test('#219 v33 defers the recovered page when a different passage fails to embed (T65)', async t => {
  const file = attachment(3, true);
  const children: number[] = [];
  const item = paper(1, [file.id], children);
  const { pdf, note, server, update, rows, covered, checkUnchanged } = await fixture(t, [item], [file]);
  pdf.failSecond = true;
  assert.equal((await update()).status, 'partial');
  const saved = await rows();
  checkPages(saved, file.key, [1]);

  pdf.failSecond = false;
  children.push(note.id);
  server.rejectNote = true;
  const retry = await update();
  assert.equal(retry.status, 'partial');
  assert.equal(retry.failedChunks, 1);
  assert.equal(retry.failedExtractions, 0);
  assert.deepEqual(await covered(), []);
  assert.deepEqual(await rows(), saved);

  server.rejectNote = false;
  assert.equal((await update()).status, 'completed');
  const recovered = await rows();
  assert.deepEqual(recovered.filter(r => r.noteKey).map(r => r.noteKey), [note.key]);
  checkPages(recovered.filter(r => !r.noteKey), file.key, [1, 2]);
  assert.equal((await covered()).length, 1);
  await checkUnchanged(1);
});

test('#219 v33 accepts a partial PDF cache with unknown page count until Repair (T70–T71)', async t => {
  const file = attachment(3, true, text('Orchard'));
  const { pdf, update, repair, rows, covered, checkUnchanged } = await fixture(t, [paper(1, [file.id])], [file]);
  pdf.knownCount = false;
  assert.equal((await update()).status, 'completed');
  assert.equal(pdf.reads, 0);
  assert.equal(file.reads, 1);
  assert.equal((await covered()).length, 1);
  const cached = await rows();
  assert.ok(cached.some(r => r.chunkText?.includes('Orchard')));
  assert.ok(cached.every(r => !r.chunkText?.includes('Meadow')));
  assert.ok(cached.every(r => !r.attachmentKey));
  pdf.knownCount = true;
  await checkUnchanged();
  assert.equal((await repair()).summary.repaired, 1);
  const pages = await rows();
  checkPages(pages, file.key, [1, 2]);
  assert.ok(pages.some(r => r.pageNumber === 2 && r.chunkText?.includes('Meadow')));
  await checkUnchanged();
});

test('#219 v33 misses a restored second snapshot until Repair (#208, T76)', async t => {
  const one = attachment(3, false, text('FirstSnapshot')), two = attachment(4, false);
  const { update, repair, rows, covered, checkUnchanged } = await fixture(t, [paper(1, [one.id, two.id])], [one, two]);
  assert.equal((await update()).status, 'completed');
  assert.deepEqual([one.reads, two.reads], [1, 1]);
  assert.equal((await covered()).length, 1);
  assert.ok((await rows()).some(r => r.chunkText?.includes('FirstSnapshot')));
  two.cached = text('SecondSnapshot');
  await checkUnchanged();
  assert.equal((await repair()).summary.repaired, 1);
  const restored = await rows();
  assert.ok(restored.some(r => r.chunkText?.includes('FirstSnapshot')));
  assert.ok(restored.some(r => r.chunkText?.includes('SecondSnapshot')));
  assert.ok(restored.every(r => !r.attachmentKey));
  await checkUnchanged();
});

test('#219 Repair restores a lost passage even with a matching fingerprint (T96)', async t => {
  const file = attachment(3, true);
  const { db, update, repair, rows, checkUnchanged } = await fixture(t, [paper(1, [file.id])], [file]);
  assert.equal((await update()).status, 'completed');
  const content = async () => (await rows()).map(r => [r.attachmentKey, r.pageNumber, r.chunkText, r.embedding]);
  const saved = await content();
  db.exec(`DELETE FROM zotseek.chunks WHERE rowid = (
    SELECT MIN(rowid) FROM zotseek.chunks WHERE page_number = 2
  )`);
  assert.equal((await content()).length, saved.length - 1);
  await checkUnchanged();
  const { summary } = await repair();
  assert.equal(summary.repaired, 1);
  assert.equal(summary.reasons['chunk-count-differs'], 1);
  assert.equal(summary.reasons['content-changed'], 0);
  assert.deepEqual(await content(), saved);
  await checkUnchanged();
});

test('#219 v33 Repair infers Summary after all Full text passages disappear (T96)', async t => {
  const file = attachment(3, true);
  const { db, pdf, update, repair, rows, covered, checkUnchanged } = await fixture(t, [paper(1, [file.id])], [file]);
  assert.equal((await update()).status, 'completed');
  checkPages(await rows(), file.key, [1, 2]);
  db.exec('DELETE FROM zotseek.chunks');
  assert.equal((await covered()).length, 1);
  const before = pdf.reads;
  assert.equal((await repair()).summary.repaired, 1);
  assert.equal(pdf.reads, before);
  assert.deepEqual((await rows()).map(r => r.textSource), ['summary']);
  await checkUnchanged();
});

test('#219 v33 Repair misses a damaged page link when text and passage count match (T96)', async t => {
  const file = attachment(3, true);
  const { db, pdf, update, repair, rows, checkUnchanged } = await fixture(t, [paper(1, [file.id])], [file]);
  assert.equal((await update()).status, 'completed');
  checkPages(await rows(), file.key, [1, 2]);
  db.exec('UPDATE zotseek.chunks SET page_number = 9 WHERE page_number = 2');
  await checkUnchanged();
  const before = pdf.reads;
  assert.equal((await repair()).summary.repaired, 0);
  assert.equal(pdf.reads - before, 2);
  checkPages(await rows(), file.key, [1, 9]);
});

for (const withPdf of [false, true]) {
  test('#220 v33 abstract Update after a rejected note, PDF attached=' + withPdf, async t => {
    const files = withPdf ? [attachment(3, true)] : [];
    const parent = paper(1, files.map(f => f.id), [5]);
    const { pdf, note, server, update, rows, covered, checkUnchanged } = await fixture(t, [parent], files, 'abstract');
    server.rejectNote = true;
    const first = await update();
    assert.equal(first.status, 'partial');
    assert.equal(first.failedChunks, 1);
    assert.deepEqual((await rows()).map(r => r.textSource), ['summary']);
    assert.deepEqual(await covered(), []);

    server.rejectNote = false;
    assert.equal((await update()).status, 'completed');
    assert.deepEqual((await rows()).map(r => r.noteKey), [undefined, note.key]);
    await checkUnchanged(1);
    assert.equal(pdf.reads, 0);
    assert.ok(files.every(f => !f.reads));
    // v33 cannot distinguish an out-of-scope PDF from a pending full-text read.
    assert.equal((await covered()).length, withPdf ? 0 : 1);
  });
}

for (const repairOffline of [false, true]) {
  test('#219 v33 replacement PDF returns after removal of the primary, offline Repair=' + repairOffline, async t => {
    const primary = attachment(3, true), replacement = attachment(4, true);
    const attachments = [primary.id, replacement.id];
    const { update, repair, rows, checkUnchanged } = await fixture(t, [paper(1, attachments)], [primary, replacement]);
    assert.equal((await update()).status, 'completed');
    checkPages(await rows(), primary.key, [1, 2]);

    attachments.shift();
    replacement.online = false;
    assert.equal((await update()).status, 'partial');
    assert.deepEqual((await rows()).map(r => r.textSource), ['summary']);
    assert.equal((await rows())[0].contentHash, '');
    if (repairOffline) {
      assert.equal((await repair()).summary.repaired, 1);
      assert.ok((await rows())[0].contentHash);
    }
    replacement.online = true;
    // T77 needs the pending replacement to survive Repair while the file is absent.
    if (repairOffline) {
      await checkUnchanged();
      assert.deepEqual((await rows()).map(r => r.textSource), ['summary']);
    } else {
      assert.equal((await update()).status, 'completed');
      checkPages(await rows(), replacement.key, [1, 2]);
      assert.ok((await rows()).some(r => r.chunkText?.includes('Supplement')));
      await checkUnchanged();
    }
  });
}
