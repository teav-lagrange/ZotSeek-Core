import { installZoteroStub } from './helpers/zotero-stub';
import { database } from './helpers/index-v34';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readSources, type SourceRead } from '../src/core/sources-v34';
import { IndexStoreV34, type Snapshot } from '../src/core/index-store-v34';
import type { Scope } from '../src/core/index-rows-v34';

const full: Scope = { mode: 'full', includeChildNotes: true, modelId: 'A', dimensions: 2 };
const summary: Scope = { ...full, mode: 'abstract', includeChildNotes: false };
const id = { libraryKey: 'user', itemKey: 'ITEM0001' };
const empty: Snapshot = {
  ...id, title: null, abstract: null, chunks: [], indexedAt: null, contentHash: null,
  wasTruncated: false, needsUpdate: false, needsRetry: false, covered: false,
};

function fixture() {
  const z = installZoteroStub();
  const item = {
    id: 1, libraryID: 1, title: 'Title', abstract: 'Short abstract', files: [2, 3, 4, 5], notes: [6, 7],
    getDisplayTitle() { return this.title; }, getField() { return this.abstract; },
    getAttachments() { return this.files; }, getNotes() { return this.notes; },
  };
  function attachment(id: number, pdf: boolean, text = '') {
    return {
      id, key: 'FILE000' + id, parentID: 1, online: true, attachmentText: text,
      isPDFAttachment: () => pdf, isSnapshotAttachment: () => !pdf,
      async fileExists() { return this.online; },
      async getFilePathAsync() { return this.online ? this.key + '.html' : false; },
    };
  }
  const main = attachment(2, true), supplement = attachment(3, true);
  const a = attachment(4, false, 'HTML A'), b = attachment(5, false, 'HTML B');
  const first = { id: 6, key: 'NOTE0006', getNote: () => '<p>One</p>' };
  const last = { id: 7, key: 'NOTE0007', getNote: () => '<p>Two</p>' };
  const items = [main, supplement, a, b, first, last];
  z.Items.get = (id: number) => items.find(c => c.id === id);
  z.Items.getAsync = async (id: number) => z.Items.get(id);
  const pages: Record<number, (string | null)[]> = { 2: ['One', 'Two', 'Three'], 3: ['Supplement'] };
  z.Fulltext = { getPages: async (id: number) => ({ total: pages[id].length }) };
  z.PDFWorker = { async getFullText(id: number, [page]: number[]) {
    const text = pages[id][page];
    if (text === null) throw new Error('Unreadable page');
    return { text };
  } };
  return { item, main, supplement, a, b, first, last, pages, z };
}

test('Summary reads one bibliographic source, optionally child notes, and no files', async () => {
  const { item } = fixture();
  item.getAttachments = () => { throw new Error('Not requested'); };
  const initial = await readSources(item, summary, empty);
  assert.equal(initial.success, true);
  assert.deepEqual(initial.chunks.map(c => c.chunkText), ['Title\n\nShort abstract']);
  item.title = item.abstract = '';
  const blank = await readSources(item, summary, empty);
  assert.equal(blank.success, true);
  assert.equal(blank.chunks.length, 0);
  assert.match(blank.contentHash, /^v1:sha256:[0-9a-f]{64}$/);
  const notes = await readSources(item, { ...summary, includeChildNotes: true }, empty);
  assert.equal(notes.success, true);
  assert.deepEqual(notes.chunks.map(c => c.noteKey), ['NOTE0006', 'NOTE0007']);
  await assert.rejects(readSources(item, { ...full, mode: 'intermediate' }, empty), /Unsupported/);
});

test('T92/T128 and #187 hash the full card, stable identities, ordered passages and physical positions', async () => {
  const { item, main, pages } = fixture();
  item.title = 'Z'.repeat(301);
  const read = () => readSources(item, full, empty);
  const result = await read();
  assert.equal(result.success, true);
  assert.deepEqual(result.chunks.map(c => c.attachmentKey || c.noteKey || c.sourceType),
    ['summary', 'FILE0004', 'FILE0005', 'FILE0002', 'FILE0002', 'FILE0002', 'FILE0003', 'NOTE0006', 'NOTE0007']);
  item.files.reverse();
  item.notes.reverse();
  assert.deepEqual(await read(), result);
  const hash = () => read().then(r => r.contentHash);
  assert.equal((await readSources(item, full, empty, { maxChunks: 40, maxTokens: 300 })).contentHash,
    result.contentHash);
  item.title += '!';
  assert.notEqual(await hash(), result.contentHash);
  item.title = item.title.slice(0, -1);
  pages[2].unshift('');
  assert.notEqual(await hash(), result.contentHash);
  pages[2].shift();
  pages[2].reverse();
  assert.notEqual(await hash(), result.contentHash);
  pages[2].reverse();
  main.key = 'OTHER002';
  assert.notEqual(await hash(), result.contentHash);
});

test('The v1 fingerprint covers UTF-8 tuples and includes every occurrence of a repeated passage', async () => {
  const { item, pages } = fixture();
  item.title = 'Résumé';
  item.abstract = '';
  item.files = [2];
  item.notes = [];
  pages[2] = ['Same', 'Same'];
  const result = await readSources(item, full, empty);
  const payload = JSON.stringify(['Résumé', null, [['summary', null], ['pdf', 'FILE0002']], [
    ['summary', null, 'summary', 'Résumé', null, null, null, null, null],
    ['pdf', 'FILE0002', 'content', 'Résumé\n\nSame', 1, 0, null, null, null],
    ['pdf', 'FILE0002', 'content', 'Résumé\n\nSame', 2, 0, null, null, null],
  ]]);
  assert.equal(result.contentHash, 'v1:sha256:' + createHash('sha256').update(payload).digest('hex'));
});

test('T21 documents and notes have separate budgets. A limit never hides a failed read', async () => {
  const { item, a, main } = fixture();
  const limited = await readSources(item, full, empty, { maxChunks: 1 });
  assert.equal(limited.success, true);
  assert.equal(limited.wasTruncated, true);
  assert.deepEqual(limited.chunks.map(c => c.sourceType), ['summary', 'note']);
  main.online = false;
  a.attachmentText = '';
  const failed = await readSources(item, full, empty, { maxChunks: 1 });
  assert.equal(failed.success, false);
  assert.deepEqual(failed.issues.map(i => i.key), [a.key, main.key]);
});

test('T67–T76 distinguish a verified scan, an empty HTML cache and a PDF cache without physical links', async () => {
  const { item, pages, a, b, main } = fixture();
  pages[2] = ['\n', ''];
  const scan = await readSources(item, full, empty);
  assert.equal(scan.success, true);
  assert.ok(!scan.chunks.some(c => c.attachmentKey === main.key));
  main.online = false;
  main.attachmentText = 'Cached text';
  a.attachmentText = '';
  const result = await readSources(item, full, empty);
  assert.equal(result.success, false);
  assert.deepEqual(result.issues.map(i => i.key), [a.key, main.key]);
  const pdf = result.chunks.find(c => c.attachmentKey === main.key)!;
  assert.match(pdf.chunkText, /Cached text/);
  assert.equal(pdf.pageNumber, undefined);
  assert.deepEqual(result.chunks.filter(c => c.sourceType === 'html').map(c => c.attachmentKey), [b.key]);
  a.attachmentText = 'Restored';
  main.online = true;
  pages[2] = ['Available again'];
  assert.equal((await readSources(item, full, empty)).success, true);
});

test('T69/T71 use the physical page count for a fresh PDF, and require evidence of a complete read', async () => {
  const { item, main, z } = fixture();
  item.files = [main.id];
  item.notes = [];
  z.Fulltext.getPages = async () => ({});
  z.PDFWorker.getFullText = async () => ({ text: '', totalPages: 2 });
  const scan = await readSources(item, full, empty);
  assert.equal(scan.success, true);
  assert.deepEqual(scan.chunks.map(c => c.sourceType), ['summary']);
  z.PDFWorker.getFullText = async () => ({ text: 'First page' });
  const uncertain = await readSources(item, full, empty);
  assert.equal(uncertain.success, false);
  assert.equal(uncertain.chunks[1].pageNumber, 1);
  z.Fulltext.getPages = async () => ({ total: 1 });
  z.PDFWorker.getFullText = async (_id: number, [page]: number[]) =>
    ({ text: 'Physical page ' + page, totalPages: 3 });
  const verified = await readSources(item, full, empty);
  assert.equal(verified.success, true);
  assert.deepEqual(verified.chunks.slice(1).map(c => c.pageNumber), [1, 2, 3]);
});

test('T70/T76 keep two PDF caches and two snapshots distinct, even without physical page links', async () => {
  const { item, main, supplement, a, b } = fixture();
  main.online = supplement.online = false;
  main.attachmentText = 'Main cache';
  supplement.attachmentText = 'Other cache';
  const result = await readSources(item, full, empty);
  assert.equal(result.success, false);
  const bodies = result.chunks.filter(c => c.attachmentKey);
  assert.deepEqual(bodies.map(c => [c.attachmentKey, c.chunkText.split('\n\n')[1]]), [
    [a.key, a.attachmentText], [b.key, b.attachmentText],
    [main.key, main.attachmentText], [supplement.key, supplement.attachmentText],
  ]);
  assert.ok(bodies.every(c => c.pageNumber == null && c.paragraphIndex == null));
});

test('#208 checks an unusually short cache against the right snapshot and accepts a genuine edit', async t => {
  const { item, a, b, z } = fixture();
  item.files = [a.id, b.id];
  item.title = 'Long parent title'.repeat(20);
  b.attachmentText = 'Original text on disk. '.repeat(30);
  let html = '<body>' + b.attachmentText + '</body>';
  const paths: string[] = [];
  z.File = { getContentsAsync: async (path: string) => { paths.push(path); return html; } };
  const { read, write, snapshot } = storage(t, item);
  await write(await read());
  const original = await snapshot();
  a.attachmentText = 'HTML C';
  b.attachmentText = 'Short & valid';
  const failed = await read();
  assert.deepEqual(failed.issues, [{ sourceType: 'html', key: b.key }]);
  await write(failed);
  assert.deepEqual((await snapshot()).chunks, original.chunks);
  html = '<html><head><title>Other title</title></head><body><p>Short &amp; <b>valid</b></p></body></html>';
  const genuine = await read();
  assert.equal(genuine.success, true);
  await write(genuine);
  const refreshed = await snapshot();
  assert.ok(refreshed.chunks.some(c => c.attachmentKey === b.key && c.chunkText?.includes('Short & valid')));
  assert.ok(refreshed.chunks.some(c => c.attachmentKey === a.key && c.chunkText?.includes('HTML C')));
  assert.equal((await read()).success, true);
  assert.deepEqual(paths, [b.key + '.html', b.key + '.html']);
});

test('T63–T68, T77 and T104 preserve verified links and remove only confirmed keys in SQLite', async t => {
  const { item, pages, main, supplement, last, first } = fixture();
  const { read, write, snapshot } = storage(t, item);
  pages[2][1] = null;
  const partial = await read();
  assert.deepEqual(partial.issues, [{ sourceType: 'pdf', key: main.key, pages: [2] }]);
  await write(partial);
  const savedPages = async () => (await snapshot()).chunks.filter(c => c.attachmentKey === main.key)
    .map(c => c.pageNumber);
  assert.deepEqual(await savedPages(), [1, 3]);
  pages[2][1] = 'Two';
  await write(await read());
  assert.deepEqual(await savedPages(), [1, 2, 3]);
  const before = await snapshot();
  item.files.reverse();
  pages[2] = ['', '', ''];
  item.title = 'Changed title';
  await write(await read());
  assert.deepEqual(await snapshot(), { ...before, covered: false, needsRetry: true });
  item.files = [99, 3, 4, 5];
  const uncertain = await read();
  assert.equal(uncertain.success, false);
  assert.deepEqual(uncertain.removedSources, []);
  await write(uncertain);
  assert.deepEqual(await savedPages(), [1, 2, 3]);
  item.files = [3, 4, 5];
  item.notes = [7];
  supplement.online = false;
  last.getNote = () => { throw new Error('Note unavailable'); };
  const replacement = await read();
  assert.deepEqual(replacement.removedSources, [
    { sourceType: 'pdf', key: main.key }, { sourceType: 'note', key: first.key },
  ]);
  await write(replacement);
  const final = await snapshot();
  assert.deepEqual(final.chunks.map(c => c.attachmentKey ?? c.noteKey ?? c.sourceType),
    ['summary', 'FILE0004', 'FILE0005', supplement.key, last.key]);
  assert.equal(final.title, 'Title');
  assert.equal(final.contentHash, before.contentHash);
  assert.equal(final.needsRetry, true);
});

function storage(t: TestContext, item: ReturnType<typeof fixture>['item']) {
  const store = new IndexStoreV34(database(t).open, () => true);
  t.after(() => store.close());
  const snapshot = async () => (await store.read(full, [id]))[0];
  return {
    snapshot,
    read: async () => readSources(item, full, await snapshot()),
    write: (result: SourceRead) => store.write(store.begin(full), [{
      ...id, ...result,
      indexedAt: result.success ? '2027-01-02T10:00:00Z' : undefined,
      contentHash: result.success ? result.contentHash : undefined,
      chunks: result.chunks.map(c => ({ ...c, embedding: [1, 0] })),
    }]),
  };
}
