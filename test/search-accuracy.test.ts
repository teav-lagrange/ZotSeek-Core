import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import { SearchConditions } from './helpers/host-reads';
import assert from 'node:assert/strict';
import { getActiveModelId } from '../src/core/model-registry';
import { SearchEngine } from '../src/core/search-engine';
import { excludedItems } from '../src/core/search-scope';
import { HybridSearchEngine } from '../src/core/hybrid-search';
import { createSearchService } from '../src/core/search-service';
import { runSearchTool } from '../src/server/http-tools';
import type { PaperEmbedding } from '../src/core/storage-types';

type Doc = { title: string; scores: number[]; group?: boolean; book?: boolean; collection?: number };

async function fixture(docs: Doc[]) {
  const { store, zotero: z } = await openTestStore({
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
  const chunks: PaperEmbedding[] = [];
  const items = docs.map(({ title, group, book, scores, collection }, i) => {
    const id = i + 1, key = 'DOC' + String(id).padStart(5,'0'), libraryID = group ? 4 : 1;
    z.itemIds.set(libraryID + '/' + key, id);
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
  z.Search = class extends SearchConditions {
    async search() {
      if (this.books) {
        return items.filter(item => item.itemType === 'book'
          && (this.libraryID === undefined || item.libraryID === this.libraryID)).map(item => item.id);
      }
      assert.ok(this.libraryID !== undefined);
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
  return { store, engine, api: createSearchService(new HybridSearchEngine(engine), engine), z, scopes, queries };
}

test('search reuses a normalized vector and applies topK to eligible passages', async () => {
  const { api, engine, queries } = await fixture([
    { title: 'atlas', scores: [.9, .8, .7] },
    { title: 'river', scores: [1], group: true },
  ]);
  const options = { returnAllChunks: true, topK: 2, candidateFilter: (p: {libraryKey: string}) => p.libraryKey === 'user' };
  const expected = await api.search('atlas', options);
  assert.deepEqual(expected.map(r => [r.itemKey, r.chunkIndex, r.chunkText]), [
    ['DOC00001', 0, 'atlas 0'], ['DOC00001', 1, 'atlas 1'],
  ]);
  const queryEmbedding = await engine.embedQueryNormalized('atlas');
  const actual = await api.search('offline', { ...options, queryEmbedding });
  assert.deepEqual(actual, expected);
  assert.deepEqual(queries, ['atlas', 'atlas']);
});

test('both similar-document methods rank papers by stored vectors and omit excerpts', async () => {
  const { api, queries } = await fixture([
    { title: 'source', scores: [1] }, { title: 'river', scores: [.75, .8], group: true },
    { title: 'below threshold', scores: [.2] }, { title: 'excluded', scores: [.95] },
  ]);
  const rows = await api.findSimilar(1, {
    excludeItemIds: [4], returnAllChunks: true, queryEmbedding: new Float32Array([0, 0, 1]),
    candidateFilter: () => assert.fail('findSimilar must not invoke a passage filter'),
  });
  assert.deepEqual(rows, await api.findSimilarByIdentity('user', 'DOC00001', { excludeItemIds: [4] }));
  assert.deepEqual(rows.map(r => [r.libraryKey, r.itemKey, r.matchedChunkIndex]), [['group:34', 'DOC00002', 1]]);
  assert.equal(rows[0].chunkIndex, undefined);
  assert.equal(rows[0].chunkText, undefined);
  assert.equal(rows[0].pageNumber, undefined);
  assert.deepEqual(await api.findSimilar(1, { libraryId: 4, minSimilarity: .9 }), []);
  assert.deepEqual(queries, []);
});

test('book exclusions follow the live type and library and keep caller exclusions', async () => {
  const { z } = await fixture([
    { title: 'personal', scores: [1], book: true },
    { title: 'group', scores: [1], book: true, group: true },
    { title: 'article', scores: [1] },
  ]);
  assert.deepEqual(await excludedItems(1), new Set([1]));
  assert.deepEqual(await excludedItems(4, [3]), new Set([2, 3]));
  assert.deepEqual(await excludedItems(), new Set([1, 2]));
  z.Items.get(1).itemType = 'journalArticle';
  assert.deepEqual(await excludedItems(), new Set([2]));
  z.Prefs.set('zotseek.excludeBooks', false);
  z.Search = class { constructor() { assert.fail('Unexpected book search'); } };
  assert.deepEqual(await excludedItems(4, [3]), new Set([3]));
});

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
  const { results: wire } = await runSearchTool({ query: 'atlas', mode: 'hybrid' }, api);
  assert.deepEqual(wire.filter(r => r.source === 'keyword').map(r => [r.itemKey, r.semanticScore]), [
    ['DOC00002', .01], ['DOC00003', null],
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

test('two models at the same passage number never exchange text, page or coverage', async () => {
  const { store, api, z } = await fixture([{title:'delta', scores:[1]}, {title:'river', scores:[.9]}]);
  const first = getActiveModelId();
  const [original] = await store.getItemChunksByIdentity('user', 'DOC00001');
  await store.put({ ...original, modelId: 'bge-m3', chunkText: 'delta second model', pageNumber: 8 });
  for (const [model, text, page, covered] of [
    [first, 'delta 0', 1, 2], ['bge-m3', 'delta second model', 8, 1], [first, 'delta 0', 1, 2],
  ] as const) {
    z.Prefs.set('zotseek.embeddingModel', model, true);
    assert.deepEqual((await store.getStats()).coverage, {covered, total:2});
    const [best] = await api.search('delta');
    assert.deepEqual([best.chunkText, best.pageNumber], [text, page]);
    const {results} = await api.searchQueries(['delta'], {mode:'hybrid'});
    assert.deepEqual([results[0].chunkText, results[0].pageNumber], [text, page]);
  }
});

test('reject stale query vectors and mid-ranking model changes', async () => {
  const { store, z, api } = await fixture([{title:'delta',scores:[1]}]);
  const stale = new SearchEngine({
    isReady: () => true, init: async () => {},
    async embedQuery() { return {embedding:[1,0,0],modelId:'bge-m3',processingTimeMs:0}; },
  }, store);
  await assert.rejects(stale.search('delta'), /query model/);
  await assert.rejects(api.search('delta', {candidateFilter: () => {
    z.Prefs.set('zotseek.embeddingModel', 'bge-m3', true);
    return true;
  }}), /Model changed/);
});

test('opposing keyword and semantic ranks follow the selected weight and RRF constant', async () => {
  const { api, z } = await fixture([{title:'delta',scores:[.1]},{title:'river',scores:[1]}]);
  const prefix = 'extensions.zotero.zotseek.hybridSearch.';
  z.Prefs.set(prefix+'autoAdjustWeights',false,true);
  z.Prefs.set(prefix+'rrfK',9,true);
  for (const [percent,id] of [[0,1],[100,2]]) {
    z.Prefs.set(prefix+'semanticWeightPercent',percent,true);
    const {results} = await api.searchQueries(['delta'],{mode:'hybrid'});
    assert.equal(results[0].itemId,id);
    assert.equal(results[0].rrfScore, .1);
  }
});

test('T105–T108 with warm vectors, a stale keyword hit and a one-result budget', async () => {
  const { api, z, store } = await fixture([
    { title: 'atlas', scores: [1, .95], group: true },
    { title: 'atlas', scores: [.87] },
    { title: 'atlas', scores: [.72] },
  ]);
  const group = z.Libraries.get(4);
  const hits = async () => (await api.search('atlas', { topK: 1 })).map(row => row.itemId);
  const similar = async () => (await api.findSimilar(2, { topK: 1 })).map(row => row.itemId);
  const source = () => api.findSimilarByIdentity('group:34', 'DOC00001', { topK: 1 });
  const hidden = async () => {
    const seen = new Set<number>();
    const rows = await api.search('atlas', {
      topK: 1, returnAllChunks: true,
      candidateFilter(row) { seen.add(row.itemId!); return true; },
    });
    assert.deepEqual([...seen].sort(), [2, 3]);
    assert.deepEqual(rows.map(row => row.itemId), [2]);
    assert.deepEqual(await hits(), [2]);
    assert.deepEqual(await similar(), [3]);
    await assert.rejects(source(), /not indexed/);
    for (const mode of ['semantic', 'hybrid', 'keyword'] as const) {
      for (const queries of [['atlas'], ['atlas', 'atlas']]) {
        const { raw } = await api.searchQueries(queries, { mode, finalTopK: 1 });
        assert.deepEqual(raw.map(hit => hit.itemId), [2]);
        assert.equal('libraryKey' in raw[0], false);
      }
      const scoped = await api.searchQueries(['atlas'], { mode, libraryId: 4 });
      assert.deepEqual(scoped.results, []);
    }
  };
  assert.deepEqual(await hits(), [1]);
  assert.deepEqual(await similar(), [1]);
  assert.equal((await source())[0].itemId, 2);
  const cache = await store.getAllCached(undefined, getActiveModelId());
  group.getDataLoaded = () => null;
  group.getDataLoadedPromise = () => new Promise(() => {});
  group.waitForDataLoad = () => assert.fail('already loading');
  await hidden();
  group.getDataLoaded = () => true;
  assert.deepEqual(await hits(), [1]);
  z.itemIds.delete('4/DOC00001');
  await hidden();
  z.itemIds.set('4/DOC00001', 1);
  assert.deepEqual(await similar(), [1]);
  z.Groups.get = () => false;
  z.Libraries.getAll = () => [z.Libraries.get(1)];
  await hidden();
  await hidden();
  assert.equal(await store.getAllCached(undefined, getActiveModelId()), cache);
  assert.equal(await store.getChunkCountByIdentity('group:34', 'DOC00001'), 2);
});

test('a change during ranking retries with the same vector and refills the top slot', async () => {
  const { api, z, queries } = await fixture([
    { title: 'best', scores: [1], group: true }, { title: 'second', scores: [.8] },
  ]);
  let retries = 0;
  const rows = await api.search('atlas', {
    topK: 1,
    candidateFilter(row) {
      if (row.libraryKey === 'group:34') z.itemIds.delete('4/DOC00001');
      return true;
    },
    onRetry: () => { retries++; },
  });
  assert.equal(retries, 1);
  assert.deepEqual(queries, ['atlas']);
  assert.deepEqual(rows.map(row => row.itemId), [2]);
});
