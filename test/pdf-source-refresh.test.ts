import { openTestStore } from './helpers/sqlite-db';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine, indexingEngine } from './helpers/v33/indexing-engine';
import { runIndexRepair } from './helpers/v33/index-repair';
import { getActiveModelId } from '../src/core/model-registry';
import { SearchEngine } from '../src/core/search-engine';
import { runBulkIndex } from '../src/ui/bulk-index-controller';

function pdf(id: number, key: string, marker: string, count: number) {
  const body = 'Surveyors counted wild bees along a meadow path during the spring flowering season. '.repeat(4).trim();
  const pages = Array.from({ length: count }, (_, i) => marker + (i + 1) + '. ' + body);
  return {
    id, key, pages, libraryID: 1, parentID: 1, online: true, knownCount: true, attachmentText: pages.join('\n\n'),
    isAttachment: () => true, isPDFAttachment: () => true, isSnapshotAttachment: () => false,
    async fileExists() { return this.online; },
  };
}

async function fixture(t: TestContext, withSupplement: boolean) {
  const { store, db, zotero: z } = await openTestStore({
    'zotseek.indexingMode': 'full', 'zotseek.excludeBooks': false,
  });
  t.after(() => db.close());
  const article = pdf(2, 'PAPER234', 'ArticleMarker', 4);
  const supplement = pdf(3, 'EXTRA234', 'SupplementMarker', 2);
  const item = {
    id: 1, libraryID: 1, key: 'TEST2345', title: 'Bee survey',
    files: withSupplement ? [article, supplement] : [article],
    getDisplayTitle() { return this.title; },
    getField: () => 'Observations of wild bees in orchards during the flowering season.',
    isRegularItem: () => true, getTags: () => [], getNotes: () => [],
    getAttachments() { return this.files.map(f => f.id); },
  };
  const file = (id: number) => item.files.find(f => f.id === id)!;
  z.getMainWindow = () => ({});
  z.Libraries.get = () => ({ libraryType: 'user' });
  for (const record of [item, article, supplement]) z.itemIds.set('1/' + record.key, record.id);
  z.Items.get = (id: number) => id === item.id ? item : file(id);
  z.Items.getAsync = async (id: number) => z.Items.get(id);
  z.Items.getByLibraryAndKey = (_library: number, key: string) => item.files.find(f => f.key === key);
  z.Attachments = { LINK_MODE_LINKED_URL: 3 };
  // Cached text remains accessible when Zotero no longer knows the page count.
  z.Fulltext = {
    getPages: async (id: number) => file(id).online && file(id).knownCount ? { total: file(id).pages.length } : {},
  };
  z.PDFWorker = {
    async getFullText(id: number, [page]: number[]) {
      if (!file(id).online) throw Error('PDF is offline');
      return { text: file(id).pages[page] };
    },
  };
  const modelId = getActiveModelId();
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => modelId, isServerBacked: () => true,
    async embedDocuments(texts) { return texts.map(s => s.includes('ArticleMarker') ? [1, 0] : [0, 1]); },
    async embed() { throw Error('unexpected local inference'); },
    async setModel() { throw Error('unexpected model switch'); },
  });
  const search = new SearchEngine({
    isReady: () => true, async init() {},
    embedQuery: async () => ({ embedding: [1, 0], modelId, processingTimeMs: 1 }),
  }, store);
  const logger = { info() {}, debug() {}, error() {}, warn() {} };
  const ctx = { ready: async () => store, logger, invalidate() {} };
  const manual = () => runBulkIndex(ctx, [item], undefined, false, engine);
  const auto = () => engine.run(async () => {
    const { targets } = await engine.select(store, [item], 'auto');
    return engine.process(store, logger, targets, modelId, { kind: 'auto', mode: 'full' }, ctx.invalidate);
  });
  const repair = () => indexingEngine.run(() =>
    runIndexRepair({ store, modelId, logger, items: [item] }, ctx.invalidate));
  const check = async (expected = article) => {
    const rows = (await store.getItemChunksByIdentity('user', item.key)).filter(r => r.textSource !== 'summary');
    assert.deepEqual(rows.map(r => r.attachmentKey), expected.pages.map(() => expected.key));
    assert.deepEqual(rows.map(r => r.pageNumber), expected.pages.map((_, i) => i + 1));
    for (const [i, row] of rows.entries()) {
      assert.ok(row.chunkText?.includes(expected.pages[i]));
      assert.doesNotMatch(row.chunkText!, expected === article ? /SupplementMarker/ : /ArticleMarker/);
    }
    const hits = await search.search('ArticleMarker');
    if (expected === article) assert.match(hits[0]?.chunkText ?? '', /ArticleMarker/);
    else assert.deepEqual(hits, []);
  };
  assert.equal((await manual()).status, 'completed');
  await check();
  return { item, article, supplement, check, manual, auto, repair, db, store };
}

for (const path of ['manual', 'auto', 'repair'] as const) {
  for (const scenario of ['complete cache', 'partial cache', 'unknown page count', 'readable supplement']) {
    const withSupplement = scenario === 'readable supplement';
    const issue = withSupplement ? '#185' : '#184';
    test(`${issue} ${scenario} cannot replace the verified PDF during ${path}`, async t => {
      const state = await fixture(t, withSupplement);
      const { item, article, check } = state;
      if (scenario === 'unknown page count') article.knownCount = false;
      else article.online = false;
      if (scenario === 'partial cache') article.attachmentText = article.pages.slice(0, 2).join('\n\n');
      if (path !== 'repair') item.title = 'Revised bee survey';
      const outcome = await state[path]();
      await check();
      if ('summary' in outcome) {
        assert.equal(outcome.summary.keptUnreachable, 1);
        assert.equal(outcome.summary.repaired, 0);
      } else {
        if ('status' in outcome) {
          assert.equal(outcome.status, 'partial');
          assert.equal(outcome.failedExtractions, 1);
        }
        assert.equal(outcome.retainedPdfs, 1);
        assert.equal(outcome.recorded, 0);
      }

      // Only a new physical read can see this change. Repair can reuse the same vectors.
      article.online = true;
      article.knownCount = true;
      article.pages.reverse();
      await state[path]();
      await check();
      assert.equal((await state.manual()).status, 'unchanged');
    });
  }
}

test('#185 reordering two readable PDFs keeps the article as the source', async t => {
  const { item, manual, check } = await fixture(t, true);
  item.files.reverse();
  item.title = 'Revised bee survey';
  assert.equal((await manual()).status, 'completed');
  await check();
});

test('#185 removing the article allows the supplement on Update without a parent edit', async t => {
  const { item, supplement, manual, check } = await fixture(t, true);
  item.files = [supplement];
  assert.equal((await manual()).status, 'completed');
  await check(supplement);
  assert.equal((await manual()).status, 'unchanged');
});

test('#185 a later verified page still identifies the article when the first row lacks a key', async t => {
  const { item, article, db, manual, check } = await fixture(t, true);
  db.exec('UPDATE zotseek.chunks SET attachment_key = NULL WHERE page_number = 1');
  article.online = false;
  item.title = 'Revised bee survey';
  const outcome = await manual();
  assert.equal(outcome.status, 'partial');
  assert.equal(outcome.retainedPdfs, 1);
  article.online = true;
  assert.equal((await manual()).status, 'completed');
  await check();
});

test('#185 an offline supplement does not block repair of the verified article', async t => {
  const { item, article, supplement, repair, check } = await fixture(t, true);
  item.files.reverse();
  supplement.online = false;
  article.pages.reverse();
  assert.equal((await repair()).summary.repaired, 1);
  await check();
});

for (const path of ['manual', 'repair'] as const) {
  test('#185 ' + path + ' drops detached links even if the remaining PDF is offline', async t => {
    const state = await fixture(t, true);
    const { item, supplement, store, manual, check } = state;
    item.files = [supplement];
    supplement.online = false;
    supplement.attachmentText = '';
    const outcome = await state[path]();
    if ('summary' in outcome) assert.equal(outcome.summary.retryLater, 1);
    else assert.equal(outcome.status, 'partial');
    const rows = await store.getItemChunksByIdentity('user', item.key);
    assert.deepEqual(rows.map(row => row.textSource), ['summary']);
    supplement.online = true;
    assert.equal((await manual()).status, 'completed');
    await check(supplement);
  });
}
