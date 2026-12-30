import { openTestStore } from './helpers/sqlite-db';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine, indexingEngine } from '../src/core/indexing-engine';
import { runIndexRepair } from '../src/core/index-repair';
import { getActiveModelId } from '../src/core/model-registry';
import { SearchEngine } from '../src/core/search-engine';
import { runBulkIndex } from '../src/ui/bulk-index-controller';

const passage = (marker: string) =>
  marker + ' Field observations of nesting bees in the orchard during the spring flowering season. '.repeat(3);

async function fixture(t: TestContext, kind: 'snapshot' | 'pdf') {
  const { store, db, zotero: z } = await openTestStore({
    'zotseek.indexingMode': 'full', 'zotseek.indexNotes': true, 'zotseek.excludeBooks': false,
  });
  t.after(() => db.close());
  const modelId = getActiveModelId();
  const warnings: string[] = [];
  const logger = { info() {}, debug() {}, error() {}, warn(message: string) { warnings.push(message); } };
  const item = {
    id: 1, libraryID: 1, key: 'TEST2345', title: 'Bee survey', attached: true, notes: [] as number[],
    getDisplayTitle() { return this.title; },
    getField: () => 'Observations of insects in two experimental orchards in spring.',
    isRegularItem: () => true, getTags: () => [],
    getAttachments() { return this.attached ? [2] : []; },
    getNotes() { return this.notes; },
  };
  const source = {
    id: 2, key: 'FILE2345', parentID: 1, libraryID: 1, online: true, snapshot: 'WebMarker',
    pages: ['Orchard', 'Meadow', 'Hedgerow'].map(passage), errors: new Set<number>(),
    isAttachment: () => true, isPDFAttachment: () => kind === 'pdf',
    isSnapshotAttachment: () => kind === 'snapshot',
    async fileExists() { return this.online; },
    cached: '',
    get attachmentText() { return this.online && kind === 'snapshot' ? passage(this.snapshot).repeat(3) : this.cached; },
  };
  const note = { id: 3, key: 'NOTE2345', getNote: () => '<p>ChildMarker: new observations in May.</p>' };
  const control = { ...item, id: 4, key: 'TEST6789', getAttachments: () => [5] };
  const readable = {
    ...source, id: 5, key: 'FILE6789', parentID: control.id, attachmentText: passage('ControlMarker').repeat(3),
  };
  z.getMainWindow = () => ({});
  z.Libraries.get = () => ({ libraryType: 'user' });
  z.itemIds.set('1/' + item.key, item.id);
  z.itemIds.set('1/' + control.key, control.id);
  z.Items.get = (id: number) => [item, source, note, control, readable][id - 1];
  z.Items.getAsync = async (id: number) => z.Items.get(id);
  z.Attachments = { LINK_MODE_LINKED_URL: 3 };
  z.Fulltext = { getPages: async () => ({ total: source.pages.length }) };
  z.PDFWorker = {
    async getFullText(_id: number, [page]: number[]) {
      if (source.errors.has(page + 1)) throw new Error('Temporary PDF read failure');
      return { text: source.pages[page] };
    },
  };
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => modelId, isServerBacked: () => true,
    async embedDocuments(texts) { return texts.map(t => t.includes('WebMarker') ? [1, 0] : [0, 1]); },
    async embed() { throw Error('unexpected local inference'); },
    async setModel() { throw Error('unexpected model switch'); },
  });
  const search = new SearchEngine({
    isReady: () => true, async init() {},
    embedQuery: async () => ({ embedding: [1, 0], modelId, processingTimeMs: 1 }),
  }, store);
  const ctx = { ready: async () => store, logger, invalidate() {} };
  const bulk = (backfill = false) => runBulkIndex(ctx, kind === 'snapshot' && !backfill ? [item, control] : [item],
    backfill ? { type: 'notes-backfill', libraryIds: [1] } : undefined, false, engine);
  const auto = () => engine.run(async () => {
    const { targets } = await engine.select(store, [item], 'auto');
    return engine.process(store, logger, targets, modelId, { kind: 'auto', mode: 'full' }, ctx.invalidate);
  });
  const repair = () => indexingEngine.run(() =>
    runIndexRepair({ store, modelId, logger, items: [item] }, ctx.invalidate));
  const rows = (article = item) => store.getItemChunksByIdentity('user', article.key);
  const body = async () => (await rows()).filter(r => r.textSource !== 'summary' && r.textSource !== 'note');
  return { item, control, source, warnings, search, bulk, auto, repair, rows, body, prefs: z.prefs };
}

for (const path of ['manual', 'auto', 'backfill'] as const) {
  test('#182 ' + path + ' retains an unavailable snapshot and retries without another edit', async t => {
    const { item, control, source, bulk, auto, rows, search } = await fixture(t, 'snapshot');
    const checkSearch = async (marker: RegExp) => {
      const [hit] = await search.search('WebMarker');
      assert.match(hit?.chunkText ?? '', marker);
    };
    const checkEdits = async () => {
      const updated = await rows();
      assert.equal(updated[0].title, item.title);
      const notes = updated.filter(r => r.textSource === 'note');
      assert.deepEqual(notes.map(r => r.noteKey), path === 'manual' ? [] : ['NOTE2345']);
      if (path !== 'manual') assert.match(notes[0].chunkText!, /ChildMarker/);
    };
    assert.equal((await bulk()).status, 'completed');
    await checkSearch(/WebMarker/);
    if (path === 'manual') {
      item.title = 'Revised bee survey';
      control.title = 'Revised control';
    } else item.notes = [3];
    source.online = false;
    const outcome = path === 'auto' ? await auto() : await bulk(path === 'backfill');
    await checkSearch(/WebMarker/);
    await checkEdits();
    const readable = await rows(control);
    assert.equal(readable[0].title, control.title);
    assert.ok(readable.some(r => r.chunkText?.includes('ControlMarker')));
    if ('status' in outcome) {
      assert.equal(outcome.status, 'partial');
      assert.equal(outcome.failedExtractions, 1);
    } else {
      assert.ok('retainedSnapshots' in outcome);
      assert.equal(outcome.retainedSnapshots, 1);
    }
    // Distinguish a real retry from continuing to serve the saved passage.
    source.snapshot = 'WebMarkerRestored';
    source.online = true;
    assert.equal((await bulk()).status, 'completed');
    await checkEdits();
    await checkSearch(/WebMarkerRestored/);
    assert.equal((await bulk()).status, 'unchanged');
  });
}

test('#182 an intervening abstract update does not cancel the pending snapshot retry', async t => {
  const { item, source, body, bulk, prefs } = await fixture(t, 'snapshot');
  await bulk();
  source.online = false;
  item.title = 'First revision';
  assert.equal((await bulk()).status, 'partial');
  prefs.set('zotseek.indexingMode', 'abstract');
  item.title = 'Second revision';
  assert.equal((await bulk()).status, 'completed');
  assert.match((await body())[0].chunkText!, /WebMarker/);
  prefs.set('zotseek.indexingMode', 'full');
  source.online = true;
  source.snapshot = 'NewWebText';
  assert.equal((await bulk()).status, 'completed');
  assert.match((await body())[0].chunkText!, /NewWebText/);
  assert.equal((await bulk()).status, 'unchanged');
});

test('#182 intentionally detaching the snapshot clears its passages on refresh', async t => {
  const { item, body, bulk } = await fixture(t, 'snapshot');
  await bulk();
  assert.ok((await body()).length);
  item.attached = false;
  // No parent edit should be needed to remove the detached document.
  assert.equal((await bulk()).status, 'completed');
  assert.deepEqual(await body(), []);
});

for (const path of ['manual', 'auto', 'repair'] as const) {
  test('#183 ' + path + ' preserves all PDF pages when reads of pages 1 and 3 fail', async t => {
    const { item, source, bulk, auto, repair, body, warnings } = await fixture(t, 'pdf');
    const pages = async () => (await body()).map(r => [r.pageNumber, r.attachmentKey, r.chunkText] as const);
    assert.equal((await bulk()).status, 'completed');
    const before = await pages();
    assert.deepEqual(before.map(r => r[0]), [1, 2, 3]);
    // Swapping pages changes the mapping, but allows repair to reuse every existing vector.
    source.pages.reverse();
    source.errors = new Set([1, 3]);
    if (path !== 'repair') item.title = 'Revised bee survey';
    const refresh = () => path === 'repair' ? repair() : path === 'auto' ? auto() : bulk();
    const outcome = await refresh();
    assert.deepEqual(await pages(), before);
    assert.match(warnings.join(' '), /pages?\D+1\D+3\b/i);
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

    source.errors.clear();
    await refresh();
    const after = await pages();
    assert.deepEqual(after.map(([page, key]) => [page, key]), [[1, source.key], [2, source.key], [3, source.key]]);
    assert.deepEqual(after.map(([, , text]) => text?.match(/Hedgerow|Meadow|Orchard/)?.[0]),
      ['Hedgerow', 'Meadow', 'Orchard']);
  });
}

test('#183 a readable blank page and a stale cache cannot hide the failed pages', async t => {
  const { item, source, bulk, body, warnings } = await fixture(t, 'pdf');
  await bulk();
  const before = await body();
  source.cached = source.pages[1];
  source.pages[1] = ' ';
  source.errors = new Set([1, 3]);
  item.title = 'New title';
  const result = await bulk();
  assert.equal(result.status, 'partial');
  assert.equal(result.retainedPdfs, 1);
  assert.deepEqual(await body(), before);
  assert.match(warnings.join(' '), /pages?\D+1\D+3\b/i);
});

test('#183 a failed initial page read records no false coverage and can be retried', async t => {
  const { source, bulk, body } = await fixture(t, 'pdf');
  source.errors.add(1);
  assert.deepEqual(await bulk(), {
    status: 'partial', recorded: 0, chunks: 0, failedChunks: 0, failedExtractions: 1,
  });
  assert.deepEqual(await body(), []);
  source.errors.clear();
  assert.equal((await bulk()).status, 'completed');
  assert.deepEqual((await body()).map(r => r.pageNumber), [1, 2, 3]);
});

test('#183 successfully read blank pages are not extraction errors', async t => {
  const { item, source, bulk, body } = await fixture(t, 'pdf');
  await bulk();
  source.pages[0] = source.pages[2] = '  \n';
  item.title = 'Only page two has text';
  assert.equal((await bulk()).status, 'completed');
  assert.deepEqual((await body()).map(r => r.pageNumber), [2]);
});

test('#183 a deliberate passage limit is distinct from a failed page read', async t => {
  const { item, prefs, body, bulk } = await fixture(t, 'pdf');
  await bulk();
  prefs.set('zotseek.maxChunksPerPaper', 2);
  item.title = 'Bounded update';
  const outcome = await bulk();
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.failedExtractions, 0);
  assert.deepEqual((await body()).map(r => r.pageNumber), [1]);
});
