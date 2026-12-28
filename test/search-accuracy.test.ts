import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getActiveModelId } from '../src/core/model-registry';
import { SearchEngine } from '../src/core/search-engine';
import { HybridSearchEngine } from '../src/core/hybrid-search';
import { createSearchService } from '../src/core/search-service';
import { runSearchTool } from '../src/server/http-tools';
import type { PaperEmbedding } from '../src/core/storage-types';

type Doc = { title: string; scores: number[]; group?: boolean; book?: boolean; collection?: number };

async function fixture(docs: Doc[]) {
  const { store, db, zotero: z } = await openTestStore({
    'zotseek.minSimilarityPercent': 5, 'zotseek.topK': 100, 'zotseek.excludeBooks': true,
  });
  const libraries = [
    { libraryID: 1, libraryType: 'user' },
    { libraryID: 4, libraryType: 'group', groupID: 34 },
    { libraryID: 8, libraryType: 'feed' },
  ];
  z.Libraries.getAll = () => libraries;
  z.Libraries.get = (id: number) => libraries.find(l => l.libraryID === id);
  z.Groups = { get: (id: number) => id === 34 && libraries[1], getLibraryIDFromGroupID: () => 4 };
  z.Collections = { getAsync: async (id: number) => id === 12 && { libraryID: 4 } };
  z.ItemTypes = { getID: (type: string) => type === 'book' ? 2 : 1 };
  db.exec('CREATE TABLE main.items(itemID INTEGER PRIMARY KEY, libraryID INTEGER, itemTypeID INTEGER)');
  const chunks: PaperEmbedding[] = [];
  const items = docs.map(({ title, group, book, scores, collection }, i) => {
    const id = i + 1, key = 'DOC' + String(id).padStart(5,'0'), libraryID = group ? 4 : 1;
    z.itemIds.set(libraryID + '/' + key, id);
    db.prepare('INSERT INTO main.items VALUES (?, ?, ?)').all(id, libraryID, book ? 2 : 1);
    scores.forEach((value, chunkIndex) => chunks.push({
      libraryKey: group ? 'group:34' : 'user', itemKey: key, title, chunkIndex, textSource: 'content',
      modelId: getActiveModelId(), contentHash: 'seed', indexedAt: '2026-01-01T00:00:00Z',
      chunkText: title + ' ' + chunkIndex, pageNumber: chunkIndex + 1,
      embedding: [value, Math.sqrt(1 - value * value), 0],
    }));
    return {
      id, key, libraryID, collection, itemType: book ? 'book' : 'journalArticle',
      isRegularItem: () => true, getDisplayTitle: () => title, getCreators: () => [], getField: () => '',
    };
  });
  z.Items.get = (id: number) => items[id-1];
  z.Items.getAsync = async (id: number | number[]) => Array.isArray(id) ? id.map(z.Items.get) : z.Items.get(id);
  const scopes: number[] = [];
  z.Search = class {
    libraryID!: number;
    conditions = new Map<string,string>();
    addCondition(field: string, operation: string, value: string) {
      this.conditions.set(field, value ?? operation);
    }
    async search() {
      scopes.push(this.libraryID);
      const query = this.conditions.get('quicksearch-everything') ?? '';
      const collection = this.conditions.get('collectionID');
      if (collection) {
        assert.equal(this.conditions.get('recursive'), 'true');
        if (query) assert.equal(this.conditions.get('includeParentsAndChildren'), 'true');
      }
      return items.filter(item => item.libraryID === this.libraryID
        && (!collection || item.collection === Number(collection))
        && item.getDisplayTitle().includes(query)).map(item => item.id);
    }
  };
  await store.putBatch(chunks);
  const queries: string[] = [];
  const engine = new SearchEngine({
    isReady: () => true, init: async () => {},
    async embedQuery(q: string) {
      queries.push(q);
      if (q === 'offline') throw Error('HTTP 503');
      return { embedding: q === 'empty' ? [0,0,1] : [1,0,0], processingTimeMs: 0, modelId: getActiveModelId() };
    },
  }, store);
  return { store, api: createSearchService(new HybridSearchEngine(engine), engine), z, scopes, queries };
}

test('the requested window fits 60 eligible records ranked behind 50 books', async () => {
  const { api, z } = await fixture(Array.from({ length: 110 }, (_, i) =>
    ({ title: 'atlas ' + i, scores: [i < 50 ? 1 : .8], book: i < 50 })));
  const revision = api.searchRevision();
  for (const mode of ['semantic','keyword','hybrid'] as const) {
    const { results } = await api.searchQueries(['atlas'], {mode});
    assert.equal(results.length, 60, mode);
    assert.ok(results.every(row => row.itemId > 50));
    const { results: first } = await api.searchQueries(['atlas'], { mode, finalTopK: 1, excludeItemId: 51 });
    assert.equal(first[0].itemId, 52);
  }
  assert.equal((await api.search('atlas',{ topK: 100 })).length, 60);
  assert.equal((await api.findSimilar(51,{ topK: 100 })).length, 59);
  const filtered = await api.search('atlas',{ topK: 1, excludeItemIds: [51], candidateFilter: r => r.itemId !== 52 });
  assert.equal(filtered[0].itemId, 53);
  z.Prefs.set('zotseek.excludeBooks', false);
  assert.notEqual(api.searchRevision(), revision);
  const { results } = await api.searchQueries(['atlas'], {mode:'semantic',finalTopK:50});
  assert.equal(results.length, 50);
  assert.ok(results.every(row => row.itemId <= 50));
});

test('HTTP keyword scope includes groups and respects explicit libraries without embedding', async () => {
  const { api, scopes, store } = await fixture([
    { title: 'atlas', scores: [.9] }, { title: 'atlas quartz', scores: [.7], group: true },
  ]);
  const search = async (query: string, library_key?: string) =>
    (await runSearchTool({ query, library_key, mode: 'keyword' }, api)).results.map(row => row.libraryKey);
  assert.deepEqual(await search('quartz'), ['group:34']);
  assert.deepEqual(scopes, [1,4]);
  assert.deepEqual(await search('atlas'), ['user','group:34']);
  assert.deepEqual(await search('atlas','user'), ['user']);
  assert.deepEqual(await search('atlas','group:34'), ['group:34']);
  assert.deepEqual(await search('quartz','user'), []);
  await store.deleteChunksForItem('group:34', 'DOC00002');
  scopes.length = 0;
  assert.deepEqual(await search('atlas'), ['user']);
  assert.deepEqual(scopes, [1]);
  assert.deepEqual(await search('quartz','group:34'), ['group:34']);
});

test('collection constraints apply to both branches and never widen a conflicting scope', async () => {
  const { api } = await fixture([
    { title: 'atlas', scores: [1] }, { title: 'atlas', scores: [.9], group: true },
    { title: 'atlas', scores: [.8], group: true, collection: 12 },
  ]);
  for (const mode of ['semantic','keyword','hybrid'] as const) {
    const run = async (collectionId: number, libraryId?: number) =>
      (await api.searchQueries(['atlas'], { mode, collectionId, libraryId })).results.map(r => r.itemId);
    assert.deepEqual(await run(12), [3]);
    assert.deepEqual(await run(12,4), [3]);
    assert.deepEqual(await run(12,1), []);
    assert.deepEqual(await run(99), []);
  }
});

test('passage fusion credits both branches once and leaves room for a keyword-only excerpt', async () => {
  const { api } = await fixture([
    {title:'atlas', scores:[.8,.2]}, {title:'atlas', scores:[.01]}, {title:'atlas', scores:[]},
  ]);
  const { results } = await api.searchQueries(['atlas'], {
    mode:'hybrid', returnAllChunks:true, finalTopK:4, autoAdjustWeights:false,
  });
  assert.deepEqual(results.map(row => [row.itemId,row.chunkIndex,row.source,row.chunkText]), [
    [1,0,'both','atlas 0'], [1,1,'both','atlas 1'], [2,0,'keyword','atlas 0'], [3,undefined,'keyword',undefined],
  ]);
  const combined = await api.searchQueries(['atlas','empty'], { mode:'hybrid', operator:'or' });
  assert.deepEqual(combined.results.map(r => r.itemId).sort(), [1,2,3]);
  assert.equal(combined.results.find(r => r.itemId === 2)?.semanticScore, null);
});

test('a 5% cutoff keeps a 10% OR match and the best of two passages', async () => {
  const { api } = await fixture([{title:'one',scores:[.8,.2]}, {title:'two',scores:[.1]}]);
  const options = { mode:'semantic', operator:'or', returnAllChunks:true } as const;
  const scores = async (q: string[]) => (await api.searchQueries(q,options)).results.map(r => Math.round(r.semanticScore! * 100));
  assert.deepEqual(await scores(['first']), [80,20,10]);
  assert.deepEqual(await scores(['first','empty']), [80,10]);
});

test('semantic outages reject the request, while healthy zero hits and offline keywords still work', async () => {
  const { api, queries } = await fixture([{ title:'offline', scores:[.5] }]);
  for (const mode of ['semantic','hybrid'] as const) {
    await assert.rejects(api.searchQueries(['offline'], {mode}), /HTTP 503/);
    assert.deepEqual((await api.searchQueries(['empty'], {mode})).results, []);
  }
  assert.equal((await api.searchQueries(['offline'], {mode:'keyword'})).results.length, 1);
  assert.deepEqual(queries, ['offline','empty','offline','empty']);
});
