import { openTestStore } from './helpers/sqlite-db';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine } from './helpers/v33/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import { ServerInputError } from '../src/core/server-embedding-client';
import { runBulkIndex } from '../src/ui/bulk-index-controller';

async function fixture(t: TestContext, withNote: boolean) {
  const { store, db, zotero: z } = await openTestStore({ 'zotseek.indexNotes': true });
  t.after(() => db.close());
  const pdf = {
    id: 4, key: 'PAPER004', libraryID: 1, parentID: 2,
    isAttachment: () => true, isPDFAttachment: () => true, attachmentText: '',
    online: true, pages: ['orchard', 'meadow', 'woodland'],
  };
  const note = { id: 5, key: 'CHILD005', getNote: () => '<p>Independent child note about the sample.</p>' };
  const articles = [1, 2, 3].map(id => ({
    id, key: 'PARENT0' + id, libraryID: 1, title: 'Field survey ' + id,
    isRegularItem: () => true, getDisplayTitle() { return this.title; },
    getField: () => 'A detailed account of the conditions and observations at site ' + id,
    getCreators: () => [], getTags: () => [],
    getAttachments: () => id === 2 ? [pdf.id] : [],
    getNotes: () => id === 2 && withNote ? [note.id] : [],
  }));
  const records = [...articles, pdf, note];
  z.Libraries.get = () => ({ libraryType: 'user' });
  z.getMainWindow = () => ({});
  z.Items.get = (id: number) => records.find(r => r.id === id);
  z.Items.getAsync = async (id: number) => z.Items.get(id);
  for (const article of articles) z.itemIds.set('1/' + article.key, article.id);
  z.Fulltext = { getPages: async () => ({ total: pdf.pages.length }) };
  z.PDFWorker = {
    async getFullText(_id: number, [index]: number[]) {
      if (!pdf.online) throw Error('PDF is offline');
      const place = pdf.pages[index];
      return { text: `The ${place} survey recorded pollinators over several days in spring. `.repeat(6) };
    },
  };
  const model = getActiveModelId();
  let rejectWoodland = false;
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => model, isServerBacked: () => true,
    async embedDocuments(texts) {
      if (rejectWoodland && texts.some(text => text.includes('woodland'))) throw new ServerInputError(400);
      return texts.map(text => [text.length, 1]);
    },
    async embed() { throw Error('unexpected local inference'); },
    async setModel() { throw Error('unexpected model switch'); },
  });
  const logger = { info() {}, debug() {}, warn() {}, error() {} };
  const ctx = { ready: async () => store, invalidate() {}, logger };
  const update = (items: typeof articles, mode: 'abstract' | 'full', reject = false) => {
    z.prefs.set('zotseek.indexingMode', mode);
    rejectWoodland = reject;
    return runBulkIndex(ctx, items, undefined, false, engine);
  };
  const [a, b, c] = articles;
  const auto = () => engine.run(async () => {
    rejectWoodland = false;
    const { targets } = await engine.select(store, [b], 'auto');
    return engine.process(store, logger, targets, model, { kind: 'auto', mode: 'full' }, ctx.invalidate);
  });
  const covered = () => store.isIndexedByIdentity('user', b.key);
  // Read even the passages whose first pass could not write an item_models row.
  const rows = () => db.prepare(`SELECT chunk_index, text_source, chunk_text, attachment_key,
      page_number, note_key, embedding FROM zotseek.chunks c JOIN zotseek.items USING (item_pk)
      WHERE item_key = ? AND c.model_id = ? ORDER BY chunk_index`).all(b.key, model);
  function checkPassages(pages: number[]) {
    const chunks = rows();
    const body = chunks.filter(r => r.attachment_key === pdf.key);
    assert.deepEqual(body.map(r => r.page_number), pages);
    assert.equal(chunks[0].text_source, 'summary');
    assert.ok(chunks[0].chunk_text.includes(b.title));
    assert.equal(new Set(chunks.map(r => r.chunk_index)).size, chunks.length);
    assert.equal(chunks.length, 1 + body.length + Number(withNote));
    if (withNote) {
      const last = chunks.at(-1);
      assert.equal(last.text_source, 'note');
      assert.equal(last.note_key, note.key);
      assert.match(last.chunk_text, /Independent child note/);
      assert.ok(last.chunk_index > body.at(-1).chunk_index);
    }
    return body;
  }
  return { a, b, c, pdf, update, auto, covered, store, checkPassages, db };
}

for (const { name, mixed, withNote, partial } of [
  { name: 'mixed batch with a partial PDF and child note', mixed: true, withNote: true, partial: true },
  { name: 'partial PDF and child note alone', mixed: false, withNote: true, partial: true },
  { name: 'mixed batch with a partial PDF and no note', mixed: true, withNote: false, partial: true },
  { name: 'mixed batch with a complete PDF and child note', mixed: true, withNote: true, partial: false },
]) {
  test('abstract Update preserves passages and coverage for a ' + name, async t => {
    const { a, b, c, update, covered, store, checkPassages, db } = await fixture(t, withNote);
    assert.equal((await update([a], 'full')).status, 'completed');
    const initial = await update([b], 'full', partial);
    assert.equal(initial.status, partial ? 'partial' : 'completed');
    if (initial.status === 'partial') assert.equal(initial.failedChunks, 1);
    const pages = partial ? [1, 2] : [1, 2, 3];
    const before = checkPassages(pages);
    assert.equal(await covered(), !partial);
    a.title = 'Revised field survey';
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await update(mixed ? [a, b, c] : [b], 'abstract');
      assert.equal(result.status, mixed && !attempt ? 'completed' : 'unchanged');
      assert.deepEqual(checkPassages(pages), before);
      assert.equal(await covered(), !partial);
      if (mixed) {
        assert.equal((await store.getItemChunksByIdentity('user', a.key))[0].title, a.title);
        assert.equal(await store.isIndexedByIdentity('user', c.key), true);
        assert.equal((await store.getItemChunksByIdentity('user', c.key))[0].title, c.title);
      }
    }
    assert.equal((await update([b], 'full')).status, partial ? 'completed' : 'unchanged');
    checkPassages([1, 2, 3]);
    assert.equal(await covered(), true);
    assert.equal((await update([b], 'full')).status, 'unchanged');
    assert.equal(db.prepare('PRAGMA zotseek.integrity_check').all()[0].integrity_check, 'ok');
  });
}

test('abstract edits reserve the existing page positions and leave full coverage pending', async t => {
  const { b, update, covered, checkPassages } = await fixture(t, true);
  assert.equal((await update([b], 'full', true)).status, 'partial');
  const before = checkPassages([1, 2]);
  b.title = 'New title on a partially indexed paper';
  const edit = await update([b], 'abstract');
  assert.equal(edit.status, 'completed');
  assert.deepEqual(checkPassages([1, 2]), before);
  assert.equal(await covered(), false);
  assert.equal((await update([b], 'abstract')).status, 'unchanged');
  assert.equal((await update([b], 'full')).status, 'completed');
  checkPassages([1, 2, 3]);
  assert.equal(await covered(), true);
});

test('automatic full indexing keeps partial passages when the PDF is offline', async t => {
  const { b, pdf, update, auto, covered, checkPassages } = await fixture(t, true);
  assert.equal((await update([b], 'full', true)).status, 'partial');
  const before = checkPassages([1, 2]);
  assert.equal(await covered(), false);
  pdf.online = false;
  const result = await auto();
  assert.deepEqual(checkPassages([1, 2]), before);
  assert.equal(await covered(), false);
  assert.equal(result.retainedPdfs, 1);
  assert.equal(result.recorded, 0);
  pdf.online = true;
  assert.equal((await update([b], 'full')).status, 'completed');
  checkPassages([1, 2, 3]);
  assert.equal(await covered(), true);
});

test('a second embedding failure cannot shrink an already partial PDF', async t => {
  const { b, pdf, update, covered, checkPassages } = await fixture(t, true);
  assert.equal((await update([b], 'full', true)).status, 'partial');
  const before = checkPassages([1, 2]);
  assert.equal(await covered(), false);
  // Page 2 changed, so its original embedding cannot be reused. Both 2 and 3 now fail.
  pdf.pages[1] = 'revised woodland';
  const retry = await update([b], 'full', true);
  assert.equal(retry.status, 'partial');
  assert.equal(retry.failedChunks, 2);
  assert.deepEqual(checkPassages([1, 2]), before);
  assert.equal(await covered(), false);
  assert.equal((await update([b], 'full')).status, 'completed');
  assert.match(checkPassages([1, 2, 3])[1].chunk_text, /revised woodland/);
  assert.equal(await covered(), true);
});
