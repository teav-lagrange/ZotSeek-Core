import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine } from './helpers/v33/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import { hashPassages, textExtractor } from '../src/core/text-extractor';
import type { PaperEmbedding } from '../src/core/storage-types';

async function fixture(kind: 'auto' | 'backfill') {
  const { store, db, zotero } = await openTestStore({ 'zotseek.indexNotes': true });
  const model = getActiveModelId();
  let noteText = 'The edited child note now describes a new result in detail. '.repeat(3);
  const item = {
    libraryID: 1, id: 42, key: 'AAAA1111',
    getDisplayTitle: () => 'Sample article', getField: () => 'Synthetic abstract. '.repeat(10),
    getNotes: () => noteText ? [43] : [], getAttachments: () => [44],
  };
  zotero.Libraries.get = () => ({ libraryType: 'user' });
  zotero.itemIds.set('1/AAAA1111', 42);
  zotero.Items.get = (id: number) => id === 42 ? item : null;
  zotero.Items.getAsync = async (id: number) => {
    if (id !== 43) throw new Error('PDF is offline');
    return { key: 'NOTE2222', getNote: () => '<p>' + noteText + '</p>' };
  };
  const abstract = await textExtractor.extractChunksFromItem(item as any, 'abstract');
  assert.ok(abstract);
  const first: PaperEmbedding = {
    libraryKey: 'user', itemKey: item.key, chunkIndex: 0, title: 'Sample article',
    chunkText: abstract.chunks[0].text, textSource: 'summary', embedding: [1, 0],
    modelId: model, indexedAt: '2026-01-01', contentHash: 'old',
    wasTruncated: true, pagesIndexed: 19, pagesTotal: 21,
  };
  const sources = ['content', 'methods', 'findings', 'fulltext'] as const;
  const body = Array.from({ length: 19 }, (_, i) => ({
    ...first, chunkIndex: i + 1, chunkText: 'Body ' + i, embedding: [i + 1, 1],
    textSource: sources[i % sources.length], pageNumber: i + 1, paragraphIndex: 2,
    attachmentKey: 'BBBB3333', startChar: 10, endChar: 25, bbox: '[1,2,3,4]',
  }));
  const old = { ...first, chunkIndex: 20, textSource: 'note' as const, noteKey: 'NOTE2222', chunkText: 'Old' };
  await store.putBatch(kind === 'auto' ? [first, ...body, old] : [first, ...body]);
  await store.put({ ...old, modelId: 'other', chunkText: 'Other model', pagesTotal: 99 });
  const calls: string[] = [];
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => model, isServerBacked: () => true,
    async embedDocuments(texts) { calls.push(...texts); return texts.map(() => [0, 1]); },
    async embed() { throw new Error('unexpected local inference'); },
    async setModel() { throw new Error('unexpected model switch'); },
  });
  const update = () => engine.run(() => engine.process(store, { info() {}, warn() {} },
    [item], model, { kind, mode: 'abstract' }, () => {}));
  const retained = () => db.prepare(`SELECT rowid, * FROM zotseek.chunks
    WHERE model_id = 'other' OR text_source NOT IN ('note','summary') ORDER BY rowid`).all();
  return { update, retained, model, db, store, calls, removeNote: () => { noteText = ''; } };
}

for (const kind of ['auto', 'backfill'] as const) {
  test(kind + ' in abstract mode keeps all PDF rows and updates the note exactly once', async () => {
    const { update, retained, model, db, store, calls, removeNote } = await fixture(kind);
    const before = retained();
    assert.equal(before.length, 20);
    await store.getAllCached(undefined, model);
    const result = await update();
    assert.equal(result.recorded, 1);
    assert.deepEqual(retained(), before);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /edited child note/);
    const rows = await store.getItemChunksByIdentity('user', 'AAAA1111');
    assert.equal(rows.length, 21);
    assert.equal(rows[20].chunkText, calls[0]);
    assert.equal(rows[20].noteKey, 'NOTE2222');
    assert.equal((await store.getAllCached(undefined, model)).length, 21);
    const [status] = db.prepare(`SELECT pages_indexed, pages_total, was_truncated, content_hash
      FROM zotseek.item_models WHERE model_id=?`).all(model);
    assert.equal(rows[1].attachmentKey, 'BBBB3333');
    const passages = rows.map(r => ({ text: r.chunkText!, attachmentKey: r.attachmentKey, pageNumber: r.pageNumber }));
    assert.deepEqual(Object.values(status), [19, 21, 1, hashPassages(passages)]);
    assert.equal((await update()).unchanged, 1);
    removeNote();
    assert.equal((await update()).recorded, 1);
    assert.equal((await store.getAllCached(undefined, model)).length, 20);
    assert.deepEqual(retained(), before);
    assert.equal(calls.length, 1);
  });
}

test('a failed note replacement rolls back the summary, notes, vectors and coverage', async () => {
  const { update, db } = await fixture('auto');
  const snapshot = () => ['items', 'item_models', 'chunks'].map(t => db.prepare('SELECT * FROM zotseek.' + t).all());
  const before = snapshot();
  db.exec(`CREATE TRIGGER zotseek.reject_note BEFORE INSERT ON chunks WHEN NEW.text_source = 'note'
    BEGIN SELECT RAISE(FAIL,'note rejected'); END;`);
  await assert.rejects(update(), /note rejected/);
  assert.deepEqual(snapshot(), before);
});
