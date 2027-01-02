import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine, indexingEngine, PENDING_INDEX_SCOPE } from './helpers/v33/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import { closeProgressWindows } from '../src/utils/stable-progress';
import { runAutoIndex } from '../src/ui/auto-index-controller';
import { runBulkIndex, runLibraryIndex } from '../src/ui/bulk-index-controller';
import { textExtractor } from '../src/core/text-extractor';

const logger = { info(){}, debug(){}, warn(){}, error(){} };
async function fixture(extractor?: ConstructorParameters<typeof IndexingEngine>[1]) {
  const {store, db, zotero:z} = await openTestStore({'zotseek.indexNotes':true});
  z.Libraries.get = () => ({libraryType:'user'});
  z.getMainWindow = () => ({});
  const model = getActiveModelId();
  const inputs: string[] = [];
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => model, isServerBacked: () => true,
    async embedDocuments(texts) { inputs.push(...texts); return texts.map(s=>[s.length, 1]); },
    async embed() { throw Error('unexpected worker call'); },
    async setModel() { throw Error('unexpected model switch'); },
  }, extractor);
  const note = {key:'NOTE0001', text:'Original note', getNote(){return this.text;},deleted:false};
  const items = Array.from({length:26}, (_,i) => ({
    id: i+1, key:'TEST'+String(i).padStart(4,'0'), libraryID:1,
    title:'Title '+i, abstract:'A sufficiently detailed abstract for the synthetic article number '+i,
    getDisplayTitle(){return this.title;}, getField(){return this.abstract;},
    getNotes:()=>i === 0 ? [99] : [], getTags:()=>[], getAttachments:(): number[] => [],
  }));
  for (const item of items) z.itemIds.set('1/' + item.key, item.id);
  z.Items.get = (id:number) => items[id-1];
  const pdf = { isAttachment: () => true, isPDFAttachment: () => true, attachmentMIMEType: 'application/pdf' };
  z.Items.getAsync = async (id:number) => id === 100 ? pdf : id === 99 ? note : items[id-1];
  const update = (selected: typeof items) => engine.run(async () => {
    const { targets, updates } = await engine.select(store, selected, 'bulk');
    return engine.process(store, logger, targets, model, {kind:'bulk',mode:'abstract',updates}, () => {});
  });
  const ctx = { ready: async () => store, invalidate() {}, logger };
  const bulk = (n: number) => runBulkIndex(ctx, items.slice(0,n), {type:'library', libraryId:1}, false, engine);
  return {store, db, z, model, inputs, note, items, update, bulk, ctx, engine};
}

test('manual updates match fresh extraction for title, abstract, note edits and removal, preserving other models', async () => {
  const {store, db, model, inputs, note, items, update} = await fixture();
  const [a,b,c] = items;
  await update([a,b]);
  const rows = () => store.getItemChunksByIdentity('user',a.key);
  await store.put({...(await rows())[0], modelId:'other', chunkText:'Another model'});
  const untouched = () => db.prepare(`SELECT rowid, * FROM zotseek.chunks
    WHERE model_id='other' OR item_pk IN (SELECT item_pk FROM zotseek.items WHERE item_key=?)`).all(b.key);
  const original = untouched();
  const compare = async () => {
    const fresh = await textExtractor.extractChunksFromItem(a as any, 'abstract');
    assert.deepEqual((await rows()).map(r=>[r.chunkText,r.noteKey,r.embedding]),
      fresh!.chunks.map(r=>[r.text,r.noteKey,[r.text.length,1]]));
    assert.equal(await store.needsReindexByIdentity('user',a.key,fresh!.contentHash,model),false);
    assert.deepEqual(untouched(),original);
  };
  a.title='Edited title';
  assert.equal((await update([a,b,c])).recorded,2);
  await compare();
  a.abstract+=' abstract_marker';
  assert.equal((await update([a,b,c])).recorded,1);
  await compare();
  assert.ok((await rows())[0].chunkText?.includes('abstract_marker'));
  note.text='Changed note.';
  assert.equal((await update([a,b])).recorded,1);
  await compare();
  note.deleted=true;
  assert.equal((await update([a,b])).recorded,1);
  await compare();
  const n = inputs.length;
  assert.equal((await update([a,b,c])).recorded,0);
  assert.equal(inputs.length,n);
});

test('manual edits with notes disabled retain previously indexed notes without reading new text', async () => {
  const {store, z, note, items, update} = await fixture();
  await update([items[0]]);
  z.prefs.set('zotseek.indexNotes',false);
  note.text='Never read this new note';
  items[0].title='Revised title';
  await update([items[0]]);
  const rows = await store.getItemChunksByIdentity('user',items[0].key);
  assert.equal(rows[0].title,'Revised title');
  assert.match(rows[1].chunkText!,/Original note/);
});

test('completed no-op jobs at 24 and 25 clear only their own marker, errors retain it', async () => {
  const { z, db, items, update, bulk } = await fixture();
  await update(items);
  for (const n of [24,25]) {
    await bulk(n);
    assert.equal(z.prefs.has(PENDING_INDEX_SCOPE),false);
    const foreign = JSON.stringify({type:'repair',modelId:'previous'});
    z.prefs.set(PENDING_INDEX_SCOPE,foreign);
    await bulk(n);
    assert.equal(z.prefs.get(PENDING_INDEX_SCOPE),foreign);
    z.prefs.delete(PENDING_INDEX_SCOPE);
  }
  db.exec('DROP TABLE zotseek.chunks');
  await assert.rejects(bulk(25));
  assert.deepEqual(JSON.parse(String(z.prefs.get(PENDING_INDEX_SCOPE))),{type:'library',libraryId:1});
});

test('empty extraction preserves the last writing mode, duration and existing passages', async () => {
  const { ctx, engine, items, store, z, model } = await fixture({ async extractChunksFromItems() { return []; } });
  await store.put({
    libraryKey:'user', itemKey:items[1].key, title:'Existing', textSource:'content', chunkIndex:0,
    embedding:[1,0], modelId:model, contentHash:'old', indexedAt:'2026-01-01',
  });
  await store.setMetadata('indexingMode','full');
  await store.setMetadata('lastIndexDurationMs','1234');
  z.prefs.set('zotseek.indexingMode','abstract');
  const result = await runBulkIndex(ctx, [items[0]], undefined, false, engine);
  assert.equal(result.status,'skipped');
  assert.equal(await store.getMetadata('indexingMode'),'full');
  assert.equal(await store.getMetadata('lastIndexDurationMs'),1234);
  assert.deepEqual(await store.getCoverage(model), { covered:1, total:1 });
  assert.equal(engine.busy,false);
});

test('a successful rebuild reports committed work without setting a global mode', async () => {
  const { ctx, engine, items, store, z } = await fixture();
  await store.setMetadata('indexingMode','abstract');
  z.prefs.set('zotseek.indexingMode','full');
  const result = await runBulkIndex(ctx, [items[1]], undefined, true, engine);
  assert.equal(result.status,'completed');
  if (result.status !== 'completed') throw Error('expected a completed rebuild');
  assert.equal(result.recorded,1);
  assert.ok(result.chunks > 0);
  assert.equal(result.failedChunks,0);
  assert.equal(await store.getMetadata('indexingMode'), undefined);
  assert.equal(engine.busy,false);
});

test('empty and busy requests skip storage, a failed initializer rejects and the writer recovers', async () => {
  const { ctx, engine, items } = await fixture();
  const failure = new Error('store unavailable');
  let opens = 0;
  const unavailable = { ...ctx, async ready(): Promise<never> { opens++; throw failure; } };
  const submit = (batch: typeof items) => runBulkIndex(unavailable, batch, undefined, false, engine);
  const one = [items[0]];
  assert.deepEqual(await submit([]), {status:'empty'});
  await engine.run(async () => {
    assert.deepEqual(await submit(one), {status:'busy'});
    assert.equal(engine.busy,true);
  });
  assert.equal(opens,0);
  await assert.rejects(submit(one), error => error === failure);
  assert.equal(opens,1);
  assert.equal(engine.busy,false);
  assert.equal((await runBulkIndex(ctx, one, undefined, false, engine)).status,'completed');
  assert.equal((await runBulkIndex(ctx, one, undefined, false, engine)).status,'unchanged');
});

test('shutdown interrupts a bulk run without discarding its resume marker', async () => {
  const { ctx, engine, items, z } = await fixture();
  const scope = { type: 'library' as const, libraryId: 1 };
  const job = runBulkIndex({
    ...ctx, async ready() { engine.shutdown(); closeProgressWindows('shutdown'); return ctx.ready(); },
  }, items, scope, false, engine);
  await assert.rejects(job, /interrupted by plugin shutdown/);
  assert.equal(engine.busy, false);
  assert.equal(z.prefs.get(PENDING_INDEX_SCOPE), JSON.stringify(scope));
});

test('cancelled indexing releases the writer and clears only its own marker', async () => {
  const { ctx, engine, items, z } = await fixture();
  const result = await runBulkIndex({
    ...ctx, async ready() { closeProgressWindows(); return ctx.ready(); },
  }, items, {type:'library',libraryId:1}, false, engine);
  assert.deepEqual(result, {status:'cancelled'});
  assert.equal(engine.busy,false);
  assert.equal(z.prefs.has(PENDING_INDEX_SCOPE),false);
});

test('an extraction warning returns a partial result and keeps the previous metadata', async () => {
  const { ctx, engine, items, store } = await fixture({
    async extractChunksFromItems(_items, _mode, _opts, progress) {
      progress?.({ current:1, total:1, currentTitle:'Test', skipped:1, status:'error' });
      return [];
    },
  });
  await store.setMetadata('indexingMode','full');
  const outcome = await runBulkIndex(ctx, [items[0]], undefined, false, engine);
  assert.deepEqual(outcome, {status:'partial', recorded:0, chunks:0, failedChunks:0, failedExtractions:1});
  assert.equal(await store.getMetadata('indexingMode'),'full');
});

test('removal counts each stored paper once across models and ignores missing or repeated ids', async () => {
  const { items, store, engine, update } = await fixture();
  await update([items[0]]);
  const [row] = await store.getItemChunksByIdentity('user', items[0].key);
  await store.put({ ...row, modelId: 'other' });
  await store.put({ ...row, modelId: 'other', itemKey: items[2].key });
  assert.equal(await engine.removeItems(store, [1, 2, 1, 3, 42]), 2);
  assert.equal((await store.getStats()).totalChunks, 0);
  assert.equal(await engine.removeItems(store, [1, 2, 3]), 0);
});

test('a PDF read failure preserves the previous index, warns and permits a retry', async () => {
  let readable = false;
  const { ctx, engine, items, store, update, z } = await fixture({
    async extractChunksFromItems(batch, mode) {
      const row = await textExtractor.extractChunksFromItem(batch[0], 'abstract');
      assert.ok(row);
      if (mode === 'full' && readable) {
        row.chunks.push({index: 1, text: 'Recovered PDF passage', type: 'content'});
      }
      return [row];
    },
  });
  const item = items[1];
  Object.assign(item, { getAttachments: () => [100] });
  await update([item]);
  const [summary] = await store.getItemChunksByIdentity('user', item.key);
  await store.put({ ...summary, chunkIndex: 1, textSource: 'content', chunkText: 'Previous PDF passage' });
  z.prefs.set('zotseek.indexingMode', 'full');
  item.title = 'Revised title';
  const submit = () => runBulkIndex(ctx, [item], undefined, false, engine);
  const before = await store.getItemChunksByIdentity('user', item.key);
  const result = await submit();
  assert.equal(result.status, 'partial');
  assert.deepEqual(await store.getItemChunksByIdentity('user', item.key), before);
  if (result.status !== 'partial') throw Error('expected retained PDF');
  assert.equal(result.failedExtractions, 1);
  assert.equal(result.retainedPdfs, 1);
  assert.equal(result.recorded, 0);
  readable = true;
  assert.equal((await submit()).status, 'completed');
  assert.equal((await store.getItemChunksByIdentity('user', item.key))[1].chunkText, 'Recovered PDF passage');
  assert.equal((await submit()).status, 'unchanged');
});

test('automatic indexing warns about an unreadable PDF even with an unchanged summary', async () => {
  const { ctx, items, update, z } = await fixture();
  const [first, item] = items;
  await update([first, item]);
  const messages: string[] = [];
  let errors = 0;
  z.ProgressWindow = class {
    changeHeadline() {}
    show() {}
    startCloseTimer() {}
    ItemProgress = class {
      constructor(_icon: string, text: string) { messages.push(text); }
      setError() { errors++; }
      setProgress() {}
      setText(text: string) { messages.push(text); }
      setItemTypeAndIcon() {}
    };
  };
  z.prefs.set('zotseek.indexingMode', 'full');
  const submit = () => indexingEngine.run(() => runAutoIndex(ctx, [first, item], indexingEngine));
  await submit();
  assert.equal(messages.at(-1), 'zotseek-indexing-alreadyUpToDate');
  assert.equal(errors, 0);
  messages.length = 0;
  Object.assign(item, { isRegularItem: () => true, getAttachments: () => [100] });
  await submit();
  assert.equal(messages.at(-1), 'zotseek-indexing-retainedPdfs');
  assert.ok(!messages.includes('zotseek-indexing-alreadyUpToDate'));
  assert.equal(errors, 1);
});

test('excluded items retain their passages and an entirely excluded rebuild never clears the store', async () => {
  const { ctx, items, store, engine, update, z } = await fixture();
  const item = items[1];
  await update([item]);
  const original = await store.getItemChunksByIdentity('user', item.key);
  Object.assign(item, { getTags: () => [{ tag: 'skip' }] });
  item.title = 'Deferred edit';
  z.prefs.set('zotseek.excludeTag', 'skip');
  for (const kind of ['bulk', 'backfill', 'auto', 'model', 'rebuild'] as const) {
    assert.equal((await engine.select(store, [item], kind)).excluded, 1);
  }
  assert.deepEqual(await runBulkIndex(ctx, [item], undefined, true, engine), { status: 'skipped' });
  assert.deepEqual(await store.getItemChunksByIdentity('user', item.key), original);
  z.prefs.set('zotseek.excludeTag', '');
  assert.equal((await update([item])).recorded, 1);
  assert.equal((await store.getItemChunksByIdentity('user', item.key))[0].title, item.title);
});

test('rebuilding one scope clears other libraries and models after preparation', async () => {
  const { ctx, items, store, engine, update } = await fixture();
  await update([items[0]]);
  const [row] = await store.getItemChunksByIdentity('user', items[0].key);
  await store.put({ ...row, libraryKey: 'group:42', modelId: 'other' });
  const scope = { type: 'library' as const, libraryId: 1 };
  const result = await runBulkIndex(ctx, [items[1]], scope, true, engine);
  assert.equal(result.status, 'completed');
  assert.equal((await store.getStats()).totalPapers, 1);
  assert.equal(await store.getChunkCountByIdentity('group:42', row.itemKey), 0);
  assert.equal((await store.getItemChunksByIdentity('user', items[1].key)).length, 1);
});

test('both confirmation and cancellation hold the writer without changing the saved scope', async () => {
  const { ctx, engine, items, store, z, bulk } = await fixture();
  await bulk(1);
  const old = await store.getAll();
  z.Prefs.set(PENDING_INDEX_SCOPE, 'keep', true);
  const outcome = await runLibraryIndex(ctx, async () => {
    assert.equal((await bulk(2)).status, 'busy');
    assert.equal((await runBulkIndex(ctx, items, undefined, false, engine)).status, 'busy');
    await assert.rejects(engine.compact(store), /already in progress/);
    await assert.rejects(engine.clear(store), /already in progress/);
    return undefined;
  }, true, engine);
  assert.equal(outcome.status, 'cancelled');
  assert.equal(z.Prefs.get(PENDING_INDEX_SCOPE, true), 'keep');
  assert.deepEqual(await store.getAll(), old);
  assert.equal(engine.busy, false);
});

test('a late cancellation waits for the extraction to settle before admitting another writer', async () => {
  let resume!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { resume = resolve; });
  const { ctx, engine, items, store } = await fixture({
    async extractChunksFromItems() { entered(); await held; return []; },
  });
  const job = runBulkIndex(ctx, items, undefined, false, engine);
  await waiting;
  closeProgressWindows();
  try {
    assert.equal((await runBulkIndex(ctx, items, undefined, false, engine)).status, 'busy');
    await assert.rejects(engine.compact(store), /already in progress/);
  } finally { resume(); }
  assert.equal((await job).status, 'cancelled');
  assert.equal(engine.busy, false);
});

test('automatic selection distinguishes trash from the exclusion tag at the last filter', async () => {
  const { engine, store, items } = await fixture();
  const result = await engine.select(store, [
    {...items[0],deleted:true}, {...items[1],getTags:()=>[{tag:'zotseek-exclude'}]}, items[2],
  ], 'auto');
  assert.equal(result.removed,1);
  assert.equal(result.excluded,1);
  assert.deepEqual(result.targets,[items[2]]);
});

function observeAuto(z: Awaited<ReturnType<typeof fixture>>['z']) {
  const messages: string[] = [], logs: string[] = [];
  z.ProgressWindow = class {
    changeHeadline() {}
    show() {}
    startCloseTimer() {}
    ItemProgress = class {
      constructor(_icon: string, text: string) { messages.push(text); }
      setError() {}
      setProgress() {}
      setText(text: string) { messages.push(text); }
      setItemTypeAndIcon() {}
    };
  };
  return { messages, logs, logger: { ...logger, info(message: string) { logs.push(message); },
    error(message: string) { logs.push(message); } } };
}

test('automatic progress and logs distinguish entirely skipped work from a failed open', async t => {
  const { ctx, items, store, z, db } = await fixture();
  t.after(() => db.close());
  const trace = observeAuto(z);
  Object.assign(items[0], { getTags: () => [{ tag: 'zotseek-exclude' }] });
  await indexingEngine.run(() => runAutoIndex({ ...ctx, logger: trace.logger }, [items[0]], indexingEngine));
  assert.ok(trace.messages.includes('zotseek-indexing-allExcluded'));
  assert.match(trace.logs.at(-1)!, /0 indexed, 0 partial, 0 unchanged, 1 skipped, 0 failed/);
  assert.equal(await store.getCount(), 0);
  const unavailable = { ...ctx, logger: trace.logger, async ready(): Promise<never> { throw Error('cannot open'); } };
  await indexingEngine.run(() => runAutoIndex(unavailable, [items[1]], indexingEngine));
  assert.ok(trace.logs.some(line => /cannot open/.test(line)));
  assert.match(trace.logs.at(-1)!, /interrupted.*0 indexed, 0 partial/);
  assert.equal(await store.getCount(), 0);
});

test('automatic reporting counts committed parents rather than passages and reports a rollback', async t => {
  const { ctx, items, store, z, db, engine } = await fixture();
  t.after(() => db.close());
  const trace = observeAuto(z);
  Object.assign(items[1], { getTags: () => [{ tag: 'zotseek-exclude' }] });
  const run = (items: any[]) => engine.auto(items, current => runAutoIndex({ ...ctx, logger: trace.logger }, current, engine));
  await run([items[0], items[1], items[0]]);
  assert.match(trace.logs.at(-1)!, /1 indexed, 0 partial, 0 unchanged, 1 skipped, 0 failed/);
  assert.ok(trace.messages.includes('zotseek-indexing-autoResult'));
  assert.equal((await store.getItemChunksByIdentity('user', items[0].key)).length, 2);
  await run([items[0]]);
  assert.match(trace.logs.at(-1)!, /0 indexed, 0 partial, 1 unchanged, 0 skipped, 0 failed/);
  db.exec(`CREATE TEMP TRIGGER fail_chunk BEFORE INSERT ON zotseek.chunks BEGIN SELECT RAISE(ABORT, 'forced rollback'); END`);
  await run([items[2]]);
  assert.match(trace.logs.at(-1)!, /interrupted.*0 indexed, 0 partial/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM zotseek.chunks').all()[0].n, 2);
  assert.equal(await store.isIndexedByIdentity('user', items[2].key), false);
});

test('automatic failures stay distinct for two parents of the same title on retry', async t => {
  const pending = new Set([1, 2]);
  const { ctx, items, store, z, db, engine } = await fixture({
    async extractChunksFromItems(batch, _mode, _opts, progress) {
      return batch.flatMap((item, i) => {
        if (pending.has(item.id)) {
          progress?.({ current: i + 1, total: batch.length, currentTitle: 'Same title', status: 'error', skipped: 0 });
          return [];
        }
        return [{ itemId: item.id, itemKey: item.key, libraryId: item.libraryID, title: 'Same title',
          abstract: null, contentHash: 'first', wasTruncated: false, pagesTotal: 0, pagesIndexed: 0,
          chunks: [{ index: 0, text: 'Recovered summary', type: 'summary' as const }] }];
      });
    },
  });
  t.after(() => db.close());
  const trace = observeAuto(z);
  items[0].title = items[1].title = 'Same title';
  const run = () => engine.auto(items.slice(0, 2), current => runAutoIndex({ ...ctx, logger: trace.logger }, current, engine));
  await run();
  assert.match(trace.logs.at(-1)!, /0 indexed, 0 partial, 0 unchanged, 0 skipped, 2 failed/);
  pending.delete(1);
  await run();
  assert.match(trace.logs.at(-1)!, /1 indexed, 0 partial, 0 unchanged, 0 skipped, 1 failed/);
  assert.equal(await store.isIndexedByIdentity('user', items[0].key), true);
  assert.equal(await store.isIndexedByIdentity('user', items[1].key), false);
});

test('two overlapping deferred requests report only once after the writer is released', { timeout: 1000 }, async t => {
  const { ctx, items, store, z, db, engine } = await fixture();
  t.after(() => db.close());
  const one = z.Items.getAsync;
  z.Items.getAsync = async (id: number | number[]) => Array.isArray(id) ? Promise.all(id.map(one)) : one(id);
  const trace = observeAuto(z);
  const [first, second] = items;
  for (const item of [first, second]) Object.assign(item, { isNote: () => false, isAttachment: () => false });
  let done!: () => void;
  const completed = new Promise<void>(resolve => { done = resolve; });
  const task = async (current: any[]) => {
    await runAutoIndex({ ...ctx, logger: trace.logger }, current, engine);
    done();
  };
  await engine.run(async () => {
    await engine.auto([first], task);
    await engine.auto([first, second], task);
    assert.deepEqual(trace.logs, []);
    assert.equal(db.prepare('SELECT count(*) AS n FROM zotseek.chunks').all()[0].n, 0);
  });
  await completed;
  assert.equal(trace.logs.filter(line => line.includes('finished')).length, 1);
  assert.match(trace.logs.at(-1)!, /2 indexed, 0 partial, 0 unchanged, 0 skipped, 0 failed/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM zotseek.chunks').all()[0].n, 3);
});
