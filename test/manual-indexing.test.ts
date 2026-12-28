import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine, PENDING_INDEX_SCOPE } from '../src/core/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import { runBulkIndex } from '../src/ui/bulk-index-controller';
import { textExtractor } from '../src/core/text-extractor';

const logger = { info(){}, debug(){}, warn(){}, error(){} };
async function fixture() {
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
  });
  const note = {key:'NOTE0001', text:'Original note', getNote(){return this.text;},deleted:false};
  const items = Array.from({length:26}, (_,i) => ({
    id: i+1, key:'TEST'+String(i).padStart(4,'0'), libraryID:1,
    title:'Title '+i, abstract:'A sufficiently detailed abstract for the synthetic article number '+i,
    getDisplayTitle(){return this.title;}, getField(){return this.abstract;},
    getNotes:()=>i === 0 ? [99] : [], getTags:()=>[],
  }));
  z.Items.get = (id:number) => items[id-1];
  z.Items.getAsync = async (id:number) => id===99 ? note : items[id-1];
  const update = (selected: typeof items) => engine.run(async () => {
    const { targets, updates } = await engine.select(store, selected, 'bulk');
    return engine.process(store, logger, targets, model, {kind:'bulk',mode:'abstract',updates}, () => {});
  });
  const bulk = (n: number) => engine.run(() => runBulkIndex({
    ready: async () => store, invalidate() {}, logger, alert(message){ throw Error(message); },
  }, items.slice(0,n), {type:'library', libraryId:1}, false));
  return {store, db, z, model, inputs, note, items, update, bulk};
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
