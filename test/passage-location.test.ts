import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { textExtractor } from '../src/core/text-extractor';
import { IndexingEngine } from './helpers/v33/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import { SearchEngine } from '../src/core/search-engine';
import { HybridSearchEngine, type HybridSearchResult } from '../src/core/hybrid-search';
import { createSearchService } from '../src/core/search-service';
import { runSearchTool } from '../src/server/http-tools';
import { ZoteroAPI } from '../src/utils/zotero-api';

const body = 'Findings about the role of wetlands in protecting migrating herons. '.repeat(20);
const parent = (id: number, attachments: number[]) => ({
  id, key: 'TEST234' + id, libraryID: 1, isRegularItem: () => true,
  getDisplayTitle: () => 'Wetlands', getCreators: () => [], getField: () => '',
  getAttachments: () => attachments, getNotes: () => [],
});

test('a four-page PDF fallback cannot calibrate the next snapshot in the batch', async () => {
  const { zotero: z } = await openTestStore();
  const pdf = parent(1, [10]), snapshot = parent(2, [11]);
  const mixed = parent(3, [10, 11]);
  const items = [pdf, snapshot, mixed];
  z.Items.get = (id: number) => items[id - 1] ?? {
    isPDFAttachment: () => id === 10, isSnapshotAttachment: () => id === 11, attachmentText: body,
  };
  z.Fulltext = { getPages: async () => ({total: 4}) };
  z.PDFWorker = { async getFullText() { throw Error('unreadable'); } };
  const options = Object.freeze({ maxChunks: 10 });
  const batch = await textExtractor.extractChunksFromItems(items as any, 'full', options);
  assert.deepEqual(batch.map(row => row.pagesTotal), [4, 0, 0]);
  const alone = await textExtractor.extractChunksFromItem(snapshot as any, 'full', {maxChunks: 10});
  assert.deepEqual(batch[1].chunks, alone!.chunks);
  for (const row of batch) {
    assert.ok(row.chunks.length > 1);
    assert.ok(row.chunks.every(c => !c.attachmentKey));
    assert.equal(row.chunks[0].pageNumber, undefined);
  }
});

async function fixture() {
  const {store, zotero: z} = await openTestStore({ 'zotseek.excludeBooks': false });
  const first = { id: 10, parentID: 1, key: 'AAAA2222', libraryID: 1, isPDFAttachment: () => true };
  const second = { ...first, id: 11, key: 'BBBB3333', deleted: false };
  const item = { ...parent(1, [10, 11]), getBestAttachment: async () => first };
  const note = { ...first, id: 12, key: 'NOTE2222', isNote: () => true, deleted: false };
  const annotation = { id: 13, key: 'ANNO2222', parentID: 11, libraryID: 1, isAnnotation: () => true };
  const all = [item, first, second, note, annotation];
  const actions: unknown[] = [];
  z.getActiveZoteroPane = () => ({ selectItem: async (id: number) => { actions.push(id); } });
  z.Reader = { open: async (id: number, location: unknown) => { actions.push([id, location]); } };
  z.Libraries.get = () => ({ libraryType: 'user' });
  z.itemIds.set('1/' + item.key, item.id);
  z.Items.get = (id: number) => all.find(i => i.id === id);
  z.Items.getAsync = async (id: number) => z.Items.get(id);
  z.Items.getByLibraryAndKey = (lib: number, key: string) => all.find(i => i.libraryID === lib && i.key === key);
  z.Fulltext = { getPages: async (id: number) => ({total: id === 10 ? 1 : 3}) };
  z.PDFWorker = { getFullText: async (id: number, [index]: number[]) =>
    ({ text: id === 11 && index === 2 ? body : '  \n' }) };
  const model = getActiveModelId();
  const writer = new IndexingEngine({
    async init() {}, getModelId: () => model, isServerBacked: () => true,
    async embedDocuments(texts) { return texts.map(s => s.includes('herons') ? [1, 0] : [0, 1]); },
    async embed() { throw Error('unexpected local inference'); },
    async setModel() { throw Error('unexpected model switch'); },
  });
  const index = () => writer.run(() => writer.process(store, { info() {}, warn() {} },
    [item], model, {kind: 'auto', mode: 'full'}, () => {}));
  const engine = new SearchEngine({ isReady: () => true, async init() {},
    embedQuery: async () => ({embedding: [1, 0], modelId: model, processingTimeMs: 1}) }, store);
  const service = createSearchService(new HybridSearchEngine(engine), engine);
  return { index, store, service, item, second, note, actions, z };
}

test('the same passage, PDF and page survive indexing, aggregation and both link formats', async () => {
  const { index, store, service, item, second, actions } = await fixture();
  assert.equal((await index()).recorded, 1);
  const rows = await store.getItemChunksByIdentity('user', item.key);
  assert.equal(rows[0].attachmentKey, undefined);
  assert.equal(rows[1].attachmentKey, second.key);
  for (const returnAllChunks of [false, true]) {
    const { raw: [hit] } = await service.searchQueries(['herons'], {mode: 'semantic', returnAllChunks});
    assert.deepEqual([hit.attachmentKey, hit.pageNumber], [second.key, 3]);
    await new ZoteroAPI().openResult(item.id, hit);
    assert.deepEqual(actions.splice(0), [item.id, [second.id, {pageIndex: 2}]]);
  }
  const { results: [hit] } = await runSearchTool({query: 'herons', mode: 'semantic'}, service);
  assert.equal(hit.matchedChunk?.pageIsEstimate, undefined);
  assert.equal(hit.links?.openPdf, 'zotero://open-pdf/library/items/BBBB3333?page=3');
  assert.match(hit.links!.openPdfHttp!, /target=pdf&key=BBBB3333&page=3$/);
  assert.match(hit.matchedChunk!.snippet!, /herons/);
  second.key = 'CCCC4444';
  assert.equal((await index()).recorded, 1, 'same text from a different PDF must refresh the source');
  assert.equal((await store.getItemChunksByIdentity('user', item.key))[1].attachmentKey, second.key);
});

test('unknown, stale or unrelated locations keep the parent and never open the preferred PDF', async () => {
  const { item, service, second, note, actions } = await fixture();
  const hit = {itemId: item.id, itemKey: item.key, textSource: 'content', chunkText: body,
    pageNumber: 3, attachmentKey: second.key, rrfScore: 1} as HybridSearchResult;
  async function check(row: HybridSearchResult, expected: unknown[], link?: string) {
    await new ZoteroAPI().openResult(item.id, row);
    assert.deepEqual(actions.splice(0), expected);
    const { results: [r] } = await runSearchTool({query: 'herons'}, {
      searchPreferences: service.searchPreferences, searchQueries: async () => ({raw: [row], results: [row]}),
    });
    assert.equal(r.links?.select, 'zotero://select/library/items/' + item.key);
    assert.equal(r.links?.openPdf, link);
    if (!link) assert.equal(r.links?.openPdfHttp, undefined);
    return r.matchedChunk;
  }
  const ann = { ...hit, textSource: 'annotation' as const, annotationKey: 'ANNO2222' };
  await check(ann, [1, [11, {annotationID: 'ANNO2222'}]], 'zotero://open-pdf/library/items/BBBB3333?page=3&annotation=ANNO2222');
  const fromNote = { ...hit, textSource: 'note' as const, noteKey: note.key, attachmentKey: undefined };
  assert.equal((await check(fromNote, [note.id]))?.noteKey, note.key);
  assert.equal((await check({...fromNote, noteKey: undefined}, [1]))?.noteKey, undefined);
  note.deleted = true;
  await check(fromNote, [1]);
  await check({...hit, textSource: 'summary', pageNumber: 1}, [1]);
  assert.equal((await check({...hit, attachmentKey: undefined}, [1]))?.pageIsEstimate, true);
  await check({...hit, pageNumber: 0}, [1]);
  second.deleted = true;
  await check(hit, [1]);
  await check(ann, [1]);
  second.deleted = false;
  second.parentID = 2;
  await check(hit, [1]);
  second.parentID = 1;
  second.libraryID = 2;
  await check(hit, [1]);
});

test('legacy metadata has no physical page in storage or the search cache', async () => {
  const {store, zotero: z} = await openTestStore();
  z.itemIds.set('1/TEST2341', 1);
  await store.put({
    libraryKey: 'user', itemKey: 'TEST2341', title: 'Paper', chunkIndex: 0,
    textSource: 'summary', chunkText: 'Paper', modelId: 'old', indexedAt: '2026-01-01',
    contentHash: 'old', embedding: [1, 0], pageNumber: 1, paragraphIndex: 0,
  });
  const [stored] = await store.getAll();
  const [cached] = await store.getAllCached(undefined, 'old');
  for (const row of [stored, cached]) {
    assert.equal(row.pageNumber, undefined);
    assert.equal(row.paragraphIndex, undefined);
    assert.equal(row.attachmentKey, undefined);
  }
});

test('group links resolve the source in the group library', async () => {
  const { item, service, second, z } = await fixture();
  item.libraryID = second.libraryID = 2;
  z.Libraries = { userLibraryID: 1, get: () => ({ libraryType: 'group', groupID: 42 }) };
  const row = { itemId: item.id, itemKey: item.key, textSource: 'content', chunkText: body,
    pageNumber: 3, attachmentKey: second.key, rrfScore: 1 } as HybridSearchResult;
  const { results: [hit] } = await runSearchTool({query: 'herons'}, {
    searchPreferences: service.searchPreferences, searchQueries: async () => ({raw: [row], results: [row]}),
  });
  assert.equal(hit.links?.openPdf, 'zotero://open-pdf/groups/42/items/BBBB3333?page=3');
  assert.match(hit.links!.openPdfHttp!, /key=BBBB3333&library=group%3A42&page=3$/);
});
