import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ZoteroAPI } from '../src/utils/zotero-api';
import { IndexingEngine } from '../src/core/indexing-engine';
import { SearchEngine } from '../src/core/search-engine';
import { HybridSearchEngine } from '../src/core/hybrid-search';
import { getActiveModelId } from '../src/core/model-registry';
import { waitForLibraryItems } from '../src/utils/library-items';

async function fixture() {
  const { store, db, zotero: z } = await openTestStore({ 'zotseek.excludeTag': 'omit', 'zotseek.indexNotes': true });
  db.exec('CREATE TABLE main.items(itemID INTEGER PRIMARY KEY, libraryID INTEGER, itemTypeID INTEGER)');
  z.ItemTypes = { getID: (type: string) => type === 'book' ? 2 : 1 };
  const calls: number[] = [];
  const ready = new Set<number>();
  const libraries = [1, 4, 8].map(libraryID => ({
    libraryID, libraryType: libraryID === 1 ? 'user' : libraryID === 8 ? 'feed' : 'group', groupID: 34,
    getDataLoaded: () => ready.has(libraryID) || null,
    async waitForDataLoad(type: string) {
      assert.equal(type, 'item');
      calls.push(libraryID);
      await Promise.resolve();
      ready.add(libraryID);
    },
  }));
  z.Libraries.get = (id: number) => libraries.find(l => l.libraryID === id);
  z.Libraries.getAll = () => libraries;
  z.Groups = { get: (id: number) => id === 34 && libraries[1] };
  const items = [1, 2, 3].map(id => {
    const libraryID = id === 1 ? 1 : 4;
    const key = 'ITEM000' + id;
    z.itemIds.set(libraryID + '/' + key, id);
    const check = () => { if (!ready.has(libraryID)) throw Error('Item data not loaded'); };
    return {
      id, key, libraryID, itemType: 'journalArticle', isRegularItem: () => true,
      getTags() { check(); return id === 3 ? [{tag: 'omit'}] : []; },
      getDisplayTitle() { check(); return 'Article ' + id; },
      getField(k: string) { check(); return k === 'date' ? '2021-08' : 'Abstract of article ' + id; },
      getCreators() { check(); return [{lastName: 'Smith', creatorTypeID: 1}]; },
      getNotes() { check(); return id === 2 ? [9] : []; },
    };
  });
  z.Items.get = (id: number) => id === 9 ? {key: 'NOTE0009', getNote: () => 'A group note.'} : items[id-1];
  z.Items.getAsync = async (id: number | number[]) => Array.isArray(id) ? id.map(z.Items.get) : z.Items.get(id);
  z.Search = class {
    libraryID?: number;
    addCondition() {}
    async search() {
      if (!this.libraryID) return [2];
      if (!ready.has(this.libraryID)) throw Error('Cold enumeration');
      return this.libraryID === 1 ? [1] : [2, 3];
    }
  };
  const model = getActiveModelId();
  const pipeline = {
    async init() {}, isReady: () => true, getModelId: () => model, isServerBacked: () => true,
    async embedDocuments(texts: string[]) { return texts.map(() => [1, 0]); },
    async embedQuery() { return {embedding: [1, 0], modelId: model}; },
    async embed() { throw Error('unexpected local call'); },
    async setModel() { throw Error('unexpected model switch'); },
  };
  const engine = new IndexingEngine(pipeline);
  const api = new ZoteroAPI();
  const index = async (input: any[]) => {
    const { targets } = await engine.select(store, input, 'bulk');
    assert.deepEqual(targets.map(x => x.id), [1,2]);
    return engine.run(() => engine.process(store, {info() {}, warn() {}}, targets, model,
      {kind:'bulk', mode:'abstract'}, () => {}));
  };
  return { api, store, z, items, calls, index, libraries, ready, search: new SearchEngine(pipeline as any, store) };
}

test('library and collection enumeration load item data before reading fields and skip feeds', async () => {
  const { api, calls, index, store } = await fixture();
  const rows = await api.getAllLibraryItems();
  assert.equal((await index(rows)).recorded, 2);
  assert.deepEqual(calls, [1,4]);
  assert.equal((await api.getCollectionItems(90, 4)).length, 2);
  assert.deepEqual((await store.getItemChunksByIdentity('group:34', 'ITEM0002')).map(c=>c.textSource),
    ['summary', 'note']);
});

test('direct indexing loads libraries before exclusion checks and respects the note preference', async () => {
  const { items, calls, z, store, index } = await fixture();
  z.prefs.set('zotseek.indexNotes', false);
  assert.equal((await index(items)).recorded, 2);
  assert.deepEqual(calls, [1,4]);
  assert.deepEqual((await store.getItemChunksByIdentity('group:34', 'ITEM0002')).map(c=>c.textSource), ['summary']);
});

test('cold semantic, hybrid, keyword and similar results contain live group metadata', async () => {
  const { items, index, search, ready, calls } = await fixture();
  await index(items);
  const hybrid = new HybridSearchEngine(search);
  for (const mode of ['semantic','hybrid','keyword'] as const) {
    ready.delete(4);
    calls.length = 0;
    const group = (await hybrid.search('Article', {mode, libraryId: mode === 'keyword' ? 4 : undefined})).find(r => r.itemId === 2);
    assert.deepEqual([group?.title, group?.creators, group?.year], ['Article 2','Smith',2021], mode);
    assert.deepEqual(calls, [4]);
  }
  ready.delete(4);
  const [similar] = await search.findSimilar(1);
  assert.deepEqual([similar.title,similar.authors,similar.year], ['Article 2',['Smith'],2021]);
});

test('failed library loading aborts enumeration and a later request can retry', async () => {
  const { api, z, libraries } = await fixture();
  const unavailable = { ...libraries[1], waitForDataLoad: async () => { throw Error('load failed'); } };
  let fail = true;
  z.Libraries.get = (id: number) => id === 4 && fail ? unavailable : libraries.find(l => l.libraryID === id);
  await assert.rejects(api.getAllLibraryItems(), /load failed/);
  fail = false;
  await waitForLibraryItems([4]);
  assert.equal((await api.getAllLibraryItems()).length, 3);
});
