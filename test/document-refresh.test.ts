import { openTestStore } from './helpers/sqlite-db';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine } from './helpers/v33/indexing-engine';
import { runIndexRepair } from './helpers/v33/index-repair';
import { getActiveModelId } from '../src/core/model-registry';
import { SearchEngine } from '../src/core/search-engine';
import { ServerInputError } from '../src/core/server-embedding-client';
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
    extraSnapshot: false, rejectNote: false, rejectPages: false, readFailure: '',
    getDisplayTitle() { return this.title; },
    abstract: 'Observations of insects in two experimental orchards in spring.',
    getField() { return this.abstract; },
    isRegularItem: () => true, isNote: () => false, isAttachment: () => false, getTags: () => [],
    getAttachments() {
      if (this.readFailure === 'attachment list') throw Error('Cannot list attachments');
      if (this.readFailure === 'unavailable list') return undefined;
      return this.extraSnapshot ? [2, 6] : this.attached ? [2] : [];
    },
    getNotes() {
      if (this.readFailure === 'note list') throw Error('Cannot list notes');
      return this.notes;
    },
  };
  const source = {
    id: 2, key: 'FILE2345', parentID: 1, libraryID: 1, online: true, snapshot: 'WebMarker',
    pages: ['Orchard', 'Meadow', 'Hedgerow'].map(passage), errors: new Set<number>(),
    isAttachment: () => true, isPDFAttachment: () => kind === 'pdf',
    isSnapshotAttachment: () => kind === 'snapshot',
    async fileExists() { return this.online; },
    cached: '', blank: false, knownCount: true, pageReads: 0,
    get attachmentText() { return this.online && kind === 'snapshot' ? (this.blank ? '  ' : passage(this.snapshot).repeat(3)) : this.cached; },
  };
  const inputs: string[] = [];
  const note = {
    id: 3, key: 'NOTE2345', text: 'ChildMarker: new observations in May.', reads: 0,
    getNote() {
      this.reads++;
      if (item.readFailure === 'note text') throw Error('Cannot read note text');
      return '<p>' + this.text + '</p>';
    },
  };
  const later = { ...note, id: 7, key: 'NOTE6789', text: 'LaterMarker: observations made in June.' };
  const control = { ...item, id: 4, key: 'TEST6789', getAttachments: () => [5] };
  const readable = {
    ...source, id: 5, key: 'FILE6789', parentID: control.id, attachmentText: passage('ControlMarker').repeat(3),
  };
  const snapshot = {
    ...source, id: 6, key: 'SNAP2345', isPDFAttachment: () => false, isSnapshotAttachment: () => true,
    attachmentText: passage('WebMarker').repeat(3),
  };
  z.getMainWindow = () => ({});
  z.Libraries.get = () => ({ libraryType: 'user' });
  z.itemIds.set('1/' + item.key, item.id);
  z.itemIds.set('1/' + control.key, control.id);
  z.Items.get = (id: number) => [item, source, note, control, readable, snapshot, later][id - 1];
  z.Items.getAsync = async (id: number | number[]) => {
    if (Array.isArray(id)) return id.map(z.Items.get);
    if (id === source.id && item.readFailure === 'attachment lookup') throw Error('Cannot load attachment');
    if (id === source.id && item.readFailure === 'unresolved child') return false;
    if (id === source.id && item.readFailure === 'file preflight') item.readFailure = 'attachment lookup';
    if (id === note.id && item.readFailure === 'note lookup') throw Error('Cannot load note');
    return z.Items.get(id);
  };
  z.Attachments = { LINK_MODE_LINKED_URL: 3 };
  z.Fulltext = { getPages: async () => source.knownCount ? { total: source.pages.length } : {} };
  z.PDFWorker = {
    async getFullText(_id: number, [page]: number[]) {
      source.pageReads++;
      if (!source.online || source.errors.has(page + 1)) throw new Error('Temporary PDF read failure');
      return { text: source.pages[page] };
    },
  };
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => modelId, isServerBacked: () => true,
    async embedDocuments(texts) {
      inputs.push(...texts);
      if (item.rejectNote && texts.some(text => text.includes('ChildMarker'))) throw new ServerInputError(400);
      if (item.rejectPages && texts.some(text => text.includes('Field observations'))) throw new ServerInputError(400);
      return texts.map(t => t.includes('WebMarker') ? [1, 0] : [0, 1]);
    },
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
  const automatic = async (items: any[]) => {
    const { targets } = await engine.select(store, items, 'auto');
    return engine.process(store, logger, targets, modelId, { kind: 'auto', mode: 'full' }, ctx.invalidate);
  };
  const auto = () => engine.run(() => automatic([item]));
  const queueAuto = async (beforeFlush: () => void) => {
    let done!: () => void, fail!: (e: unknown) => void;
    const flushed = new Promise<void>((resolve, reject) => { done = resolve; fail = reject; });
    await engine.run(async () => {
      await engine.auto([item], async batch => {
        try { await automatic(batch); done(); } catch (e) { fail(e); }
      });
      beforeFlush();
    });
    await flushed;
  };
  const repair = (all = false) => engine.run(() =>
    runIndexRepair({ store, modelId, logger, items: all ? undefined : [item] }, ctx.invalidate, engine));
  const fillModel = (mode: 'abstract' | 'full') => engine.run(async () => {
    z.prefs.set('zotseek.indexingMode', mode);
    const { targets } = await engine.missingCoverage(store, modelId);
    return engine.process(store, logger, targets, modelId, { kind: 'model', mode }, ctx.invalidate);
  });
  const rows = (article = item) => store.getItemChunksByIdentity('user', article.key);
  const body = async () => (await rows()).filter(r => r.textSource !== 'summary' && r.textSource !== 'note');
  const coverage = () => store.getCoverage(modelId);
  const hits = () => search.search('Bee survey', { queryEmbedding: new Float32Array([0, 1]), returnAllChunks: true });
  return { item, control, source, warnings, search, bulk, auto, repair, fillModel, rows, body, prefs: z.prefs,
    coverage, hits, store, note, later, inputs, queueAuto, db, ids: z.itemIds };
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

// First-pass matrix. A successful empty read differs from an interrupted
// read. Refresh controls above cover complete indexes, removal and repair.
for (const cache of ['none', 'complete']) {
  test('#205 keep the first readable pages and retry with cache ' + cache, async t => {
    const { source, bulk, rows, body, hits, coverage } = await fixture(t, 'pdf');
    if (cache === 'complete') source.cached = source.pages.join(' ');
    source.errors.add(2);
    assert.deepEqual(await bulk(), {
      status: 'partial', recorded: 0, chunks: 3, failedChunks: 0, failedExtractions: 1,
    });
    assert.deepEqual(await coverage(), { covered: 0, total: 1 });
    const before = await rows();
    const matches = await hits();
    assert.ok(matches.some(hit => hit.textSource === 'summary' && hit.chunkText?.includes('Bee survey')));
    const pages = matches.filter(hit => hit.pageNumber).sort((a, b) => a.pageNumber! - b.pageNumber!);
    assert.deepEqual(pages.map(hit => [hit.pageNumber, hit.attachmentKey]), [[1, source.key], [3, source.key]]);
    assert.match(pages[0].chunkText!, /Orchard/);
    assert.match(pages[1].chunkText!, /Hedgerow/);
    source.errors.add(3);
    assert.equal((await bulk()).status, 'partial');
    assert.deepEqual(await rows(), before);
    source.errors.clear();
    assert.equal((await bulk()).status, 'completed');
    assert.deepEqual((await body()).map(r => [r.pageNumber, r.attachmentKey]), [[1, source.key], [2, source.key], [3, source.key]]);
    assert.deepEqual(await coverage(), { covered: 1, total: 1 });
    assert.equal((await bulk()).status, 'unchanged');
    assert.equal((await rows()).length, 4);
  });
}

for (const recovery of ['Update', 'targeted repair', 'library repair']) {
  test('#186 restore a missing PDF through ' + recovery + ' without a parent edit', async t => {
    const { source, bulk, repair, body, hits, coverage, rows } = await fixture(t, 'pdf');
    source.pages.push(passage('Lake'));
    source.online = false;
    source.knownCount = recovery !== 'Update';
    assert.deepEqual(await bulk(), {
      status: 'partial', recorded: 0, chunks: 1, failedChunks: 0, failedExtractions: 1,
    });
    assert.deepEqual(await coverage(), { covered: 0, total: 1 });
    assert.deepEqual((await hits()).map(hit => hit.textSource), ['summary']);
    assert.equal((await bulk()).status, 'partial');
    assert.equal((await rows()).length, 1);
    source.online = source.knownCount = true;
    if (recovery === 'Update') assert.equal((await bulk()).status, 'completed');
    else assert.equal((await repair(recovery === 'library repair')).summary.repaired, 1);
    assert.deepEqual((await body()).map(r => r.pageNumber), [1, 2, 3, 4]);
    assert.deepEqual(await coverage(), { covered: 1, total: 1 });
    assert.equal((await bulk()).status, 'unchanged');
    assert.equal((await hits()).filter(hit => hit.textSource === 'summary').length, 1);
    assert.equal((await rows()).length, 5);
  });
}

for (const failure of ['attachment list', 'unavailable list', 'attachment lookup', 'unresolved child', 'file preflight']) {
  test('#186 repair cannot certify a partial summary after a failed ' + failure, async t => {
    const { item, source, bulk, repair, body, rows, coverage } = await fixture(t, 'pdf');
    item.rejectPages = true;
    assert.equal((await bulk()).status, 'partial');
    const before = await rows();
    assert.deepEqual(before.map(r => r.textSource), ['summary']);
    assert.equal(source.pageReads, 3);
    item.rejectPages = false;
    item.readFailure = failure;
    const { summary } = await repair(true);
    assert.equal(summary.repaired, 0);
    assert.equal(summary.skippedUnreadable, 1);
    assert.deepEqual(await rows(), before);
    assert.deepEqual(await coverage(), { covered: 0, total: 1 });
    item.readFailure = '';
    assert.equal((await bulk()).status, 'completed');
    assert.deepEqual((await body()).map(r => r.pageNumber), [1, 2, 3]);
    assert.deepEqual(await coverage(), { covered: 1, total: 1 });
    assert.equal((await bulk()).status, 'unchanged');
  });
}

test('#186 only confirmed removal lets abstract repair complete a pending summary', async t => {
  const { item, source, bulk, repair, prefs, coverage } = await fixture(t, 'pdf');
  source.online = false;
  assert.equal((await bulk()).status, 'partial');
  prefs.set('zotseek.indexingMode', 'abstract');
  item.readFailure = 'attachment list';
  item.title = 'Edited while attachments are unavailable';
  await bulk();
  assert.equal((await repair()).summary.skippedUnreadable, 1);
  assert.deepEqual(await coverage(), { covered: 0, total: 1 });
  item.readFailure = '';
  item.attached = false;
  assert.equal((await repair()).summary.repaired, 1);
  assert.deepEqual(await coverage(), { covered: 1, total: 1 });
  assert.equal((await bulk()).status, 'unchanged');
});

for (const indexNotes of [false, true]) {
  test('#205 repair preserves unreadable notes and partial pages, indexNotes=' + indexNotes, async t => {
    const { item, source, bulk, repair, rows, coverage, prefs } = await fixture(t, 'pdf');
    item.notes = [3];
    source.errors.add(3);
    assert.equal((await bulk()).status, 'partial');
    const before = await rows();
    const note = before.find(r => r.noteKey === 'NOTE2345');
    assert.ok(note);
    source.errors.clear();
    prefs.set('zotseek.indexNotes', indexNotes);
    for (const failure of ['note list', 'note lookup', ...(indexNotes ? ['note text'] : [])]) {
      item.readFailure = failure;
      const { summary } = await repair(true);
      assert.equal(summary.repaired, 0);
      assert.equal(summary.skippedUnreadable, 1);
      assert.deepEqual(await rows(), before);
      assert.deepEqual(await coverage(), { covered: 0, total: 1 });
    }
    if (indexNotes) {
      // An Update attempted too early must not erase the stored note either.
      assert.equal((await bulk()).status, 'partial');
      assert.deepEqual(await rows(), before);
    }
    item.readFailure = '';
    assert.equal((await bulk()).status, 'completed');
    const after = await rows();
    assert.deepEqual(after.filter(r => r.pageNumber).map(r => r.pageNumber), [1, 2, 3]);
    assert.deepEqual(after.filter(r => r.noteKey).map(r => [r.noteKey, r.chunkText]), [[note.noteKey, note.chunkText]]);
    assert.deepEqual(await coverage(), { covered: 1, total: 1 });
    assert.equal((await bulk()).status, 'unchanged');
  });
}

for (const partial of [false, true]) {
  for (const change of ['add', 'edit', 'replace'] as const) {
    test(`repair with notes off reads no child text after ${change}, partial=${partial}`, async t => {
      const { item, source, note, later, inputs, prefs, bulk, repair, rows, hits, coverage } = await fixture(t, 'pdf');
      item.notes = [note.id];
      if (partial) source.errors.add(2);
      assert.equal((await bulk()).status, partial ? 'partial' : 'completed');
      const original = (await rows()).find(r => r.noteKey === note.key)!;
      assert.match(original.chunkText!, /ChildMarker/);
      prefs.set('zotseek.indexNotes', false);
      source.errors.clear();
      inputs.length = note.reads = 0;
      if (change === 'edit') note.text = 'LaterMarker: changed observations in June.';
      else item.notes = change === 'replace' ? [later.id] : [note.id, later.id];
      const { summary } = await repair(true);
      assert.equal(summary.repaired, Number(partial || change === 'replace'));
      assert.equal(summary.skippedUnreadable, 0);
      const after = await rows();
      assert.deepEqual(after.filter(r => r.pageNumber).map(r => r.pageNumber), [1, 2, 3]);
      assert.deepEqual(after.filter(r => r.noteKey).map(r => [r.noteKey, r.chunkText, r.embedding]),
        change === 'replace' ? [] : [[note.key, original.chunkText, original.embedding]]);
      assert.deepEqual(await coverage(), { covered: 1, total: 1 });
      assert.equal((await bulk()).status, 'unchanged');
      assert.equal(note.reads + later.reads, 0);
      assert.ok(!inputs.some(text => /LaterMarker|ChildMarker/.test(text)));
      assert.ok((await hits()).every(r => !r.chunkText?.includes('LaterMarker')));
    });
  }

  test(`queued Auto honors disabled notes and still refreshes the PDF, partial=${partial}`, async t => {
    const { item, source, note, inputs, prefs, bulk, queueAuto, rows, coverage } = await fixture(t, 'pdf');
    item.notes = [note.id];
    if (partial) source.errors.add(2);
    await bulk();
    const before = (await rows()).find(r => r.noteKey === note.key)!;
    source.errors.clear();
    note.text = 'LaterMarker: changed while the writer was busy.';
    inputs.length = note.reads = 0;
    await queueAuto(() => prefs.set('zotseek.indexNotes', false));
    const after = await rows();
    assert.deepEqual(after.filter(r => r.pageNumber).map(r => r.pageNumber), [1, 2, 3]);
    assert.deepEqual(after.filter(r => r.noteKey).map(r => [r.noteKey, r.chunkText]), [[note.key, before.chunkText]]);
    assert.deepEqual(await coverage(), { covered: 1, total: 1 });
    assert.equal((await bulk()).status, 'unchanged');
    assert.equal(note.reads, 0);
    assert.ok(!inputs.some(text => /LaterMarker|ChildMarker/.test(text)));
    prefs.set('zotseek.indexNotes', true);
    await queueAuto(() => {});
    assert.ok((await rows()).some(r => r.chunkText?.includes('LaterMarker')));
  });
}

test('repair with notes off can recover PDF pages even when the child body is unloaded', async t => {
  const { item, note, source, prefs, bulk, repair, rows } = await fixture(t, 'pdf');
  item.notes = [note.id];
  source.errors.add(2);
  assert.equal((await bulk()).status, 'partial');
  source.errors.clear();
  prefs.set('zotseek.indexNotes', false);
  note.reads = 0;
  item.readFailure = 'note text';
  assert.equal((await repair(true)).summary.repaired, 1);
  assert.equal((await bulk()).status, 'unchanged');
  assert.equal(note.reads, 0);
  assert.match((await rows()).find(r => r.noteKey === note.key)!.chunkText!, /ChildMarker/);
});

test('notes off defers ambiguous legacy links and missing child identities until removal is certain', async t => {
  const { item, note, source, prefs, bulk, repair, rows, db } = await fixture(t, 'pdf');
  item.notes = [note.id];
  source.errors.add(2);
  assert.equal((await bulk()).status, 'partial');
  source.errors.clear();
  prefs.set('zotseek.indexNotes', false);
  note.reads = 0;
  item.notes = [999];
  assert.equal((await repair(true)).summary.skippedUnreadable, 1);
  assert.ok((await rows()).some(r => r.noteKey === note.key));
  db.exec("UPDATE zotseek.chunks SET note_key=NULL WHERE text_source='note'");
  item.notes = [note.id];
  assert.equal((await repair(true)).summary.skippedUnreadable, 1);
  assert.ok((await rows()).some(r => r.textSource === 'note'));
  item.notes = [];
  assert.equal((await repair(true)).summary.repaired, 1);
  assert.ok((await rows()).every(r => r.textSource !== 'note'));
  assert.equal(note.reads, 0);
});

for (const partial of [false, true]) {
  for (const longNote of [false, true]) {
    test(`repair preserves only the retained note limit, longNote=${longNote}, partial=${partial}`, async t => {
      const { item, source, prefs, note, bulk, repair, store, rows } = await fixture(t, 'pdf');
      item.notes = [note.id];
      if (longNote) note.text = passage('ChildMarker').repeat(60);
      prefs.set('zotseek.maxChunksPerPaper', 2);
      if (partial) source.errors.add(2);
      assert.equal((await bulk()).status, partial ? 'partial' : 'completed');
      const id = { libraryKey: 'user', itemKey: item.key };
      const read = async () => (await store.getIndexedInputs([id])).get('user|' + item.key)!;
      const before = await read();
      assert.equal(before.wasTruncated, true);
      assert.equal(before.needsRetry, partial);
      assert.equal(before.notes.length, longNote ? 2 : 1);
      prefs.set('zotseek.indexNotes', false);
      prefs.set('zotseek.maxChunksPerPaper', 25);
      source.errors.clear();
      assert.equal((await repair(true)).summary.repaired, 1);
      const after = await read();
      assert.deepEqual(after.notes, before.notes);
      assert.deepEqual((await rows()).filter(r => r.pageNumber).map(r => r.pageNumber), [1, 2, 3]);
      assert.equal(after.wasTruncated, longNote);
      assert.equal(after.needsRetry, false);
      assert.equal((await repair(true)).summary.untouched, 1);
    });
  }
}

test('repair reads the selected model’s notes even after another model updates the shared row', async t => {
  const { item, note, source, prefs, bulk, repair, store, rows } = await fixture(t, 'pdf');
  const model = getActiveModelId();
  item.notes = [note.id];
  source.errors.add(2);
  assert.equal((await bulk()).status, 'partial');
  const old = (await rows()).find(r => r.noteKey === note.key)!;
  await store.put({ ...old, modelId: 'bge-m3', contentHash: 'unrelated', chunkText: 'Other model', wasTruncated: true });
  prefs.set('zotseek.embeddingModel', 'bge-m3');
  const id = { libraryKey: 'user', itemKey: item.key };
  const read = async (idModel: string) => (await store.getIndexedInputs([id], idModel)).get('user|' + item.key)!;
  const previous = await read(model);
  assert.deepEqual(previous.notes, [{ noteKey: note.key, text: old.chunkText }]);
  assert.equal(previous.needsRetry, true);
  assert.equal(previous.wasTruncated, false);
  assert.equal(previous.contentHash, undefined);
  prefs.set('zotseek.embeddingModel', model);
  prefs.set('zotseek.indexNotes', false);
  source.errors.clear();
  assert.equal((await repair(true)).summary.repaired, 1);
  assert.deepEqual((await read(model)).notes, previous.notes);
  assert.equal((await read('bge-m3')).notes[0].text, 'Other model');
});

test('#205 repair drops deliberately removed notes when completing a partial PDF', async t => {
  const { item, source, bulk, repair, rows, coverage } = await fixture(t, 'pdf');
  item.notes = [3];
  source.errors.add(3);
  assert.equal((await bulk()).status, 'partial');
  assert.ok((await rows()).some(r => r.noteKey));
  source.errors.clear();
  item.notes = [];
  assert.equal((await repair()).summary.repaired, 1);
  assert.ok((await rows()).every(r => !r.noteKey));
  assert.deepEqual(await coverage(), { covered: 1, total: 1 });
  assert.equal((await bulk()).status, 'unchanged');
});

for (const initial of ['failed note embedding', 'missing PDF']) {
  test('#53 #186 abstract repair leaves a partial summary pending after ' + initial, async t => {
    const { item, source, prefs, bulk, repair, rows, body, coverage } = await fixture(t, 'pdf');
    if (initial === 'failed note embedding') {
      prefs.set('zotseek.indexingMode', 'abstract');
      item.notes = [3];
      item.rejectNote = true;
    } else source.online = false;
    const result = await bulk();
    assert.ok(result.status === 'partial');
    assert.equal(result.failedChunks, initial === 'failed note embedding' ? 1 : 0);
    const before = await rows();
    assert.deepEqual(before.map(r => r.textSource), ['summary']);
    const reads = source.pageReads;
    prefs.set('zotseek.indexingMode', 'abstract');
    source.online = true;
    item.rejectNote = false;
    assert.equal((await repair()).summary.repaired, 0);
    assert.equal(source.pageReads, reads);
    assert.deepEqual(await rows(), before);
    assert.deepEqual(await coverage(), { covered: 0, total: 1 });
    prefs.set('zotseek.indexingMode', 'full');
    assert.equal((await bulk()).status, 'completed');
    assert.deepEqual((await body()).map(r => r.pageNumber), [1, 2, 3]);
    assert.equal((await bulk()).status, 'unchanged');
  });
}

test('#186 readable HTML cannot complete coverage of a missing PDF without a cache', async t => {
  const { item, source, bulk, body, coverage } = await fixture(t, 'pdf');
  item.extraSnapshot = true;
  source.online = false;
  assert.equal((await bulk()).status, 'partial');
  assert.deepEqual(await coverage(), { covered: 0, total: 1 });
  const html = await body();
  assert.match(html[0].chunkText!, /WebMarker/);
  assert.ok(html.every(row => !row.attachmentKey));
  assert.equal((await bulk()).status, 'partial');
  assert.deepEqual(await body(), html);
  source.online = true;
  assert.equal((await bulk()).status, 'completed');
  assert.deepEqual((await body()).map(r => [r.pageNumber, r.attachmentKey]), [[1, source.key], [2, source.key], [3, source.key]]);
  assert.equal((await bulk()).status, 'unchanged');
});

test('#186 a missing PDF with no usable metadata remains eligible for Update', async t => {
  const { item, source, bulk, rows } = await fixture(t, 'pdf');
  item.title = item.abstract = '';
  source.online = false;
  assert.deepEqual(await bulk(), {
    status: 'partial', recorded: 0, chunks: 0, failedChunks: 0, failedExtractions: 1,
  });
  assert.deepEqual(await rows(), []);
  source.online = true;
  assert.equal((await bulk()).status, 'completed');
  assert.equal((await bulk()).status, 'unchanged');
});

test('#205 repair preserves partial pages, then completes only the active model', async t => {
  const { source, auto, repair, store, rows, body, item, coverage, bulk } = await fixture(t, 'pdf');
  const model = getActiveModelId();
  source.errors.add(2);
  assert.equal((await auto()).recorded, 0);
  const partial = await rows();
  assert.equal(await store.countIndexedItems(model), 0);
  assert.equal(await store.countIndexedItems(model, true), 1);
  assert.equal(await store.countIndexedItems('other', true), 0);
  assert.equal(await store.getItemChunkProfile('user', item.key, 'other'), null);
  await store.put({ ...partial[0], modelId: 'other', contentHash: 'another digest' });
  assert.equal((await repair()).summary.keptUnreachable, 1);
  assert.deepEqual((await body()).map(r => r.pageNumber), [1, 3]);
  assert.deepEqual(await coverage(), { covered: 0, total: 1 });
  source.errors.clear();
  assert.equal((await repair()).summary.repaired, 1);
  assert.deepEqual((await body()).map(r => r.pageNumber), [1, 2, 3]);
  assert.equal((await store.getItemChunkProfile('user', item.key, 'other'))?.contentHash, 'another digest');
  assert.equal((await bulk()).status, 'unchanged');
});

test('#186 an unavailable PDF can return in stages', async t => {
  const { source, bulk, body, coverage } = await fixture(t, 'pdf');
  source.online = false;
  assert.equal((await bulk()).status, 'partial');
  assert.deepEqual(await bulk(), {
    status: 'partial', recorded: 0, chunks: 0, failedChunks: 0, failedExtractions: 1, retainedPdfs: 1,
  });
  source.online = true;
  source.errors.add(2);
  assert.equal((await bulk()).status, 'partial');
  assert.deepEqual((await body()).map(r => r.pageNumber), [1, 3]);
  assert.deepEqual(await coverage(), { covered: 0, total: 1 });
  source.errors.clear();
  assert.equal((await bulk()).status, 'completed');
  assert.equal((await bulk()).status, 'unchanged');
});

for (const scenario of ['image-only', 'one blank page', 'abstract only', 'detached']) {
  test('#186 successful first pass with ' + scenario + ' does not schedule a retry', async t => {
    const { source, item, bulk, repair, body, coverage, prefs, rows } = await fixture(t, 'pdf');
    if (scenario === 'abstract only') prefs.set('zotseek.indexingMode', 'abstract');
    if (scenario === 'image-only') source.pages.fill(' ');
    if (scenario === 'one blank page') source.pages[1] = ' ';
    if (scenario === 'detached') item.attached = false;
    assert.equal((await bulk()).status, 'completed');
    assert.deepEqual(await coverage(), { covered: 1, total: 1 });
    assert.equal((await rows())[0].textSource, 'summary');
    assert.deepEqual((await body()).map(r => r.pageNumber), scenario === 'one blank page' ? [1, 3] : []);
    prefs.set('zotseek.indexingMode', 'full');
    assert.equal((await repair()).summary.untouched, 1);
    assert.equal((await bulk()).status, 'unchanged');
  });
}

for (const partial of [false, true]) {
  test('an abstract edit preserves pending PDF coverage and notes, partial pages=' + partial, async t => {
    const { item, source, bulk, rows, prefs, coverage } = await fixture(t, 'pdf');
    item.notes = [3];
    source.errors = new Set(partial ? [2] : [1, 2, 3]);
    assert.equal((await bulk()).status, 'partial');
    prefs.set('zotseek.indexingMode', 'abstract');
    prefs.set('zotseek.indexNotes', false);
    item.title = 'Updated survey';
    await bulk();
    assert.equal((await rows())[0].title, item.title);
    assert.deepEqual((await rows()).filter(r => r.noteKey).map(r => r.noteKey), ['NOTE2345']);
    assert.deepEqual(await coverage(), { covered: 0, total: 1 });
    prefs.set('zotseek.indexingMode', 'full');
    source.errors.clear();
    assert.equal((await bulk()).status, 'completed');
    assert.equal((await rows()).length, 5);
    assert.equal((await bulk()).status, 'unchanged');
  });
}

for (const missing of [false, true]) {
  const scenario = missing ? '#186 missing PDF' : '#205 failed page';
  test(scenario + ' stays pending through abstract model coverage', async t => {
    const { item, source, bulk, fillModel, rows, body, coverage, prefs } = await fixture(t, 'pdf');
    item.notes = [3];
    if (missing) source.online = false;
    else source.errors.add(2);
    assert.equal((await bulk()).status, 'partial');
    const pages = async () => (await body()).map(r => [r.pageNumber, r.attachmentKey, r.chunkText, r.embedding]);
    const before = await pages();
    const reads = source.pageReads;
    source.online = true;
    source.errors.clear();
    prefs.set('zotseek.indexNotes', false);
    assert.equal((await fillModel('abstract')).recorded, 0);
    assert.equal(source.pageReads, reads);
    assert.deepEqual(await pages(), before);
    assert.deepEqual(await coverage(), { covered: 0, total: 1 });
    assert.deepEqual((await rows()).filter(r => r.noteKey).map(r => r.noteKey), ['NOTE2345']);
    prefs.set('zotseek.indexingMode', 'full');
    assert.equal((await bulk()).status, 'completed');
    assert.deepEqual((await body()).map(r => r.pageNumber), [1, 2, 3]);
    assert.equal((await bulk()).status, 'unchanged');
  });
}

test('#205 a failed model retry keeps partial pages until the full batch succeeds', async t => {
  const { item, source, bulk, fillModel, rows, body, coverage } = await fixture(t, 'pdf');
  source.errors.add(2);
  assert.equal((await bulk()).status, 'partial');
  const before = await rows();
  source.errors.clear();
  item.notes = [3];
  item.rejectNote = true;
  assert.equal((await fillModel('full')).failed, 1);
  assert.deepEqual(await rows(), before);
  assert.deepEqual(await coverage(), { covered: 0, total: 1 });
  item.rejectNote = false;
  assert.equal((await fillModel('full')).recorded, 1);
  assert.deepEqual((await body()).map(r => r.pageNumber), [1, 2, 3]);
  assert.deepEqual(await coverage(), { covered: 1, total: 1 });
});

// #208 characterization only. These observations describe the existing web
// behavior and will change when its empty-snapshot policy is implemented.
for (const priorBody of [true, false]) {
  test('#208 present but empty HTML, previously indexed body=' + priorBody, async t => {
    const { item, source, bulk, repair, body } = await fixture(t, 'snapshot');
    if (priorBody) await bulk();
    source.blank = true;
    assert.equal(await source.fileExists(), true);
    assert.equal((await bulk()).status, priorBody ? 'unchanged' : 'completed');
    if (priorBody) item.title = 'Edited';
    for (let i = 0; i < 3; i++) {
      const result = await bulk();
      assert.equal(result.status, priorBody ? 'partial' : 'unchanged');
      if (result.status === 'partial') assert.equal(result.chunks, 1);
      assert.equal((await body()).length, priorBody ? 1 : 0);
    }
    source.snapshot = 'NewWebText';
    source.blank = false;
    assert.equal((await bulk()).status, priorBody ? 'completed' : 'unchanged');
    assert.equal((await bulk()).status, 'unchanged');
    if (!priorBody) {
      await repair();
      assert.deepEqual(await body(), []);
      item.title = 'Edited';
      assert.equal((await bulk()).status, 'completed');
    }
    assert.match((await body())[0].chunkText!, /NewWebText/);
  });
}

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

for (const length of [199, 200, 201, 250, 300, 301]) {
  for (const mode of ['pages', 'no PDF', 'cached PDF', 'abstract'] as const) {
    test(`Update skips an unchanged ${length}-character title (${mode})`, async t => {
      const { item, source, bulk, rows, prefs, inputs, db } = await fixture(t, 'pdf');
      item.title = 'P'.repeat(length);
      if (mode === 'no PDF') item.attached = false;
      if (mode === 'cached PDF') {
        source.knownCount = false;
        source.cached = source.pages.join(' ');
      }
      if (mode === 'abstract') prefs.set('zotseek.indexingMode', 'abstract');
      assert.equal((await bulk()).status, 'completed');
      const saved = await rows();
      const changes = () => db.prepare('SELECT total_changes() AS n').all()[0].n;
      const before = [source.pageReads, inputs.length, changes()];
      for (let pass = 0; pass < 3; pass++) assert.equal((await bulk()).status, 'unchanged');
      assert.deepEqual([source.pageReads, inputs.length, changes()], before);
      assert.deepEqual(await rows(), saved);
    });
  }
}

for (const length of [200, 201, 250]) {
  test(`Update skips a ${length}-character title when its indexed PDF is offline`, async t => {
    const { item, source, bulk, body, rows, coverage, hits, inputs, warnings, db } = await fixture(t, 'pdf');
    item.title = 'A'.repeat(length);
    assert.equal((await bulk()).status, 'completed');
    const saved = await rows();
    const before = await coverage();
    const beforeHits = await hits();
    const changes = () => db.prepare('SELECT total_changes() AS n').all()[0].n;
    const counters = [source.pageReads, inputs.length, changes(), warnings.length];
    source.online = false;
    assert.equal((await bulk()).status, 'unchanged');
    assert.deepEqual(await rows(), saved);
    assert.deepEqual(await coverage(), before);
    assert.deepEqual(await hits(), beforeHits);
    assert.ok((await body()).every(p => p.attachmentKey === source.key && p.pageNumber));
    source.online = true;
    assert.equal((await bulk()).status, 'unchanged');
    assert.deepEqual([source.pageReads, inputs.length, changes(), warnings.length], counters);
  });
}

test('Update retries an initially missing PDF and preserves complete metadata on real edits', async t => {
  const { item, source, bulk, body, rows, note, inputs } = await fixture(t, 'pdf');
  const prefix = 'Q'.repeat(300);
  item.title = prefix + 'A';
  item.abstract = 'Brief original';
  item.notes = [note.id];
  source.online = false;
  assert.equal((await bulk()).status, 'partial');
  assert.equal((await body()).length, 0);
  source.online = true;
  assert.equal((await bulk()).status, 'completed');
  assert.deepEqual((await body()).map(p => [p.attachmentKey, p.pageNumber]),
    [1, 2, 3].map(p => [source.key, p]));
  assert.equal((await bulk()).status, 'unchanged');
  for (const edit of [
    () => { item.title = prefix + 'B'; },
    () => { item.abstract = 'Brief revised'; },
    () => { note.text = 'A separate note now records a change in timing.'; },
  ]) {
    const before = inputs.length;
    edit();
    assert.equal((await bulk()).status, 'completed');
    const saved = await rows();
    assert.ok(saved.every(p => p.title === item.title && p.abstract === item.abstract));
    assert.equal(saved.find(p => p.noteKey === note.key)?.chunkText?.includes(note.text), true);
    assert.deepEqual((await body()).map(p => [p.attachmentKey, p.pageNumber]),
      [1, 2, 3].map(p => [source.key, p]));
    assert.ok(inputs.length - before <= 1, 'Reuses every unaffected vector');
    assert.equal((await bulk()).status, 'unchanged');
  }
});

test('#275 repair checks accessible items without marking the entire model done during WAIT', async t => {
  const { bulk, control, ids, repair, rows } = await fixture(t, 'snapshot');
  await bulk();
  const original = await rows(control);
  assert.ok(original.length > 0);
  ids.delete('1/' + control.key);
  const subset = await repair(true);
  assert.equal(subset.completed, true);
  assert.equal(subset.scopeComplete, false);
  assert.equal(subset.summary.checked, 1);
  ids.set('1/' + control.key, control.id);
  assert.deepEqual(await rows(control), original);
  const full = await repair(true);
  assert.equal(full.scopeComplete, true);
  assert.equal(full.summary.checked, 2);
  assert.equal((await repair()).scopeComplete, false);
});
