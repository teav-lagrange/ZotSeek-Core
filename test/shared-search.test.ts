import { installZoteroStub } from './helpers/zotero-stub';
import { installAccessibleItems } from './helpers/accessible-items';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createSearchService } from '../src/core/search-service';
import type { HybridSearchResult } from '../src/core/hybrid-search';
import { isSearchInProgress, withSearchPaused } from '../src/core/search-activity';

beforeEach(() => {
  installAccessibleItems(installZoteroStub(), new Map(Array.from({ length: 151 }, (_, i) => ['1/' + (i + 1), i + 1])));
});

function hit(itemId: number, score: number): HybridSearchResult {
  return { libraryKey: 'user', itemKey: String(itemId), itemId, semanticScore: score, rrfScore: score } as HybridSearchResult;
}

test('standalone dialogs cannot instantiate an engine, worker, store or cache', () => {
  for (const name of ['search-dialog-vtable', 'similar-documents-dialog']) {
    const { metafile } = buildSync({
      entryPoints: ['src/ui/' + name + '.ts'], bundle: true, write: false, metafile: true,
      platform: 'browser', logLevel: 'silent',
    });
    const files = Object.keys(metafile.inputs);
    assert.deepEqual(files.filter(f =>
      /\/(search-service|search-engine|hybrid-search|embedding-pipeline|embedding-cache|vector-store-sqlite)\.ts$/.test(f)
    ), []);
  }
});

test('one engine owns smart weighting, exclusion and the best passage of each item', async () => {
  const searchService = createSearchService({
    smartSearch: async () => [hit(1,.4), hit(2,.8), hit(1,.9), hit(3,1)],
    async search() { throw Error('expected smart search'); },
  });
  const opts = { mode: 'hybrid', autoAdjustWeights: true, excludeItemId: 3 } as const;
  const { raw, results } = await searchService.searchQueries(['q'], opts);
  assert.deepEqual(raw.map(r => r.itemId), [1,2,1]);
  assert.deepEqual(results, [hit(1,.9), hit(2,.8)].map(({ libraryKey, ...row }) => row));
  const passages = await searchService.searchQueries(['q'], { ...opts, returnAllChunks: true });
  assert.deepEqual(passages.results, raw);
});

test('multiple queries apply the selected threshold before AND formulas and OR', async () => {
  const thresholds: number[] = [];
  const search = async (q: string, opts: any) => {
    thresholds.push(opts.minSimilarity);
    assert.ok(opts.finalTopK === Infinity || opts.finalTopK === 100);
    return q === 'first' ? [hit(1, .9), hit(2, 1)] : [hit(1, .4), hit(3, .1)];
  };
  const searchService = createSearchService({ search, smartSearch: search });
  const run = async (operator: 'and' | 'or', andFormula: 'min' | 'product' | 'average', minSimilarity = .3) =>
    (await searchService.searchQueries(['first','second'], { operator, andFormula, minSimilarity })).results;
  assert.deepEqual(await run('and','min',.5), []);
  assert.deepEqual(thresholds, [.5,.5]);
  assert.equal((await run('and','min'))[0].semanticScore, .4);
  assert.equal((await run('and','average'))[0].semanticScore, .65);
  assert.ok(Math.abs((await run('and','product'))[0].semanticScore! - .6) < 1e-10);
  assert.deepEqual((await run('or','min')).map(r => r.queryScores), [[1,0],[.9,.4]]);
});

test('maintenance drains admitted requests and releases new ones even on failure', async () => {
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const events: string[] = [];
  const searchService = createSearchService(undefined, {
    async findSimilar() { return []; },
    async findSimilarByIdentity() { return []; },
    async search(q: string) {
      events.push(q);
      if (q === 'first') await waiting;
      return [];
    },
  });
  const first = searchService.search('first');
  assert.equal(isSearchInProgress(), true);
  const pause = withSearchPaused(async () => { events.push('replace'); throw Error('failed'); });
  const second = searchService.search('second');
  assert.deepEqual(events, ['first']);
  resume();
  await assert.rejects(pause, /failed/);
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first','replace','second']);
  assert.equal(isSearchInProgress(), false);
});

test('dialogs and HTTP share defaults while explicit options stay authoritative', async () => {
  const z = installZoteroStub({
    'zotseek.topK': 7,
    'zotseek.minSimilarityPercent': 42,
    'extensions.zotero.zotseek.hybridSearch.autoAdjustWeights': false,
  });
  const calls: any[] = [];
  const search = async (_: string, opts: any) => {
    calls.push(opts);
    return [];
  };
  const searchService = createSearchService({ search, smartSearch: search });
  const revision = searchService.searchRevision();
  await searchService.searchQueries(['first']);
  assert.equal(calls[0].finalTopK, 7);
  assert.equal(calls[0].minSimilarity, .42);
  await searchService.searchQueries(['second'], { finalTopK: 10, minSimilarity: 0 });
  assert.equal(calls[1].finalTopK, 10);
  assert.equal(calls[1].minSimilarity, 0);
  z.zotseekIndexGeneration = { value: 1 };
  assert.notEqual(searchService.searchRevision(), revision);
  const updated = searchService.searchRevision();
  z.Prefs.set('zotseek.topK', 12);
  assert.notEqual(searchService.searchRevision(), updated);
});

test('OR respects a low cutoff and chooses the best passage independently of order', async () => {
  for (const reverse of [false, true]) {
    const search = async (q: string, opts: any) => {
      assert.equal(opts.minSimilarity, .05);
      assert.equal(opts.finalTopK, 125);
      const rows = [{ ...hit(1,.8), chunkIndex: 2 }, { ...hit(1,.2), chunkIndex: 4 }, hit(2,.1)];
      return q === 'first' ? (reverse ? rows.reverse() : rows) : [hit(2,0)];
    };
    const api = createSearchService({ search, smartSearch: search });
    const { results } = await api.searchQueries(['first','second'], {
      minSimilarity: .05, operator: 'or', finalTopK: 125, returnAllChunks: true,
    });
    assert.deepEqual(results.map(r => [r.itemId, r.semanticScore, r.chunkIndex]), [[1,.8,2], [2,.1,undefined]]);
  }
});

test('literal matches survive OR independently of fusion score and back-filled cosine', async () => {
  for (const rrfScore of [.2, .4]) {
    for (const semanticScore of [null, .01, .99]) {
      const search = async (q: string) => q === 'first'
        ? [{ ...hit(1,rrfScore), semanticScore, source: 'keyword' as const }] : [];
      const api = createSearchService({ search, smartSearch: search });
      const { results } = await api.searchQueries(['first','second'], { operator: 'or', minSimilarity: .3 });
      assert.deepEqual(results.map(r => [r.itemId, r.semanticScore, r.source, r.combinedScore]),
        [[1,null,'keyword',rrfScore]]);
    }
  }
});

test('AND requires an eligible hit in each box and ranks mixed evidence before limiting', async () => {
  const literal = (id: number, keywordScore: number) => ({
    ...hit(id,.005), source: 'keyword' as const, keywordScore, semanticScore: null,
  });
  const search = async (q: string) => q === 'a'
    ? [hit(1,.8),literal(2,.6),literal(3,.9),hit(4,.25),hit(5,.9)]
    : [literal(1,.2),literal(2,.8),literal(4,1),hit(5,.7)];
  const api = createSearchService({ search, smartSearch: search });
  const query = async (finalTopK: number) => (await api.searchQueries(['a','b'], {
    minSimilarity: .3, operator: 'and', finalTopK,
  })).results;
  assert.deepEqual((await query(10)).map(r => [r.itemId,r.source,r.combinedScore,r.semanticScore]), [
    [5,'semantic',.7,.7], [2,'keyword',.6,null], [1,'both',.2,.8],
  ]);
  assert.deepEqual((await query(2)).map(r => r.itemId), [5,2]);
});

test('hybrid preferences keep zero and yield to explicit weights and automatic analysis', async () => {
  const prefix = 'extensions.zotero.zotseek.hybridSearch.';
  const z = installZoteroStub({[prefix+'autoAdjustWeights']:false,[prefix+'rrfK']:23});
  const calls: unknown[] = [];
  const service = createSearchService({
    async search(_, o) { calls.push([o?.semanticWeight,o?.rrfK]); return []; },
    async smartSearch(_, o) { calls.push(['auto',o?.rrfK]); return []; },
  });
  const revision = service.searchRevision();
  for (const percent of [0,50,100,-1,125]) {
    z.Prefs.set(prefix+'semanticWeightPercent',percent,true);
    if (percent === 0) assert.notEqual(service.searchRevision(),revision);
    await service.searchQueries(['delta']);
  }
  assert.equal(service.searchRevision(),revision);
  z.Prefs.set(prefix+'autoAdjustWeights',true,true);
  z.Prefs.set(prefix+'rrfK',0,true);
  await service.searchQueries(['delta']);
  await service.searchQueries(['delta'],{semanticWeight:0,rrfK:9});
  assert.deepEqual(calls,[[0,23],[.5,23],[1,23],[.5,23],[.5,23],['auto',60],[0,9]]);
});

function limitedSearch(groups: Record<string, HybridSearchResult[]>) {
  const search = async (q: string, opts?: { finalTopK?: number }) =>
    groups[q].slice(0, opts?.finalTopK ?? 20);
  return createSearchService({ search, smartSearch: search });
}

for (const mode of ['semantic', 'hybrid', 'keyword'] as const) {
  test(`${mode} AND keeps the only common parent at each cutoff boundary`, async () => {
    const row = (id: number, score: number): HybridSearchResult => ({
      ...hit(id, score), source: mode === 'keyword' ? 'keyword' : 'semantic',
      keywordScore: mode === 'keyword' ? score : null,
    });
    for (const rank of [50, 51, 100, 101, 151]) {
      const fillers = Array.from({ length: rank - 1 }, (_, i) => row(i + 2, .9));
      const api = limitedSearch({ a: [...fillers, row(1, .5)], b: [row(1, .8)] });
      for (const finalTopK of [5, 20, 100, 151]) {
        const { results } = await api.searchQueries(['a', 'b'], { mode, finalTopK, operator: 'and' });
        assert.deepEqual(results.map(r => r.itemId), [1], `rank ${rank}, limit ${finalTopK}`);
      }
    }
  });
}

test('AND ranks a hidden winner against a full page and all exhaustive formulas', async () => {
  const winners = [hit(1, .5), hit(1, .4)];
  const visible = Array.from({ length: 20 }, (_, i) => hit(2 + i, .89 - i / 1000));
  const fillers = Array.from({ length: 99 }, (_, i) => hit(22 + i, .75));
  const api = limitedSearch({ a: [...visible, ...fillers, ...winners],
    b: [hit(1, .8), ...visible.map(row => hit(row.itemId, .31)), ...fillers.map(row => hit(row.itemId, .25))] });
  const score = {
    min: (a: number, b: number) => Math.min(a, b),
    average: (a: number, b: number) => (a + b) / 2,
    product: (a: number, b: number) => Math.sqrt(a * b),
  };
  for (const formula of ['min', 'average', 'product'] as const) {
    const reference = [[1, score[formula](.5, .8)], ...visible.map(row =>
      [row.itemId, score[formula](row.semanticScore!, .31)])]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 20).map(row => row[0]);
    for (const inputs of [['a', 'b'], ['b', 'a']]) {
      const { results } = await api.searchQueries(inputs, { operator: 'and', andFormula: formula });
      assert.deepEqual(results.map(row => row.itemId), reference);
    }
  }
  assert.deepEqual((await api.searchQueries(['a', 'b'], { minSimilarity: .92 })).results, []);
  assert.equal((await api.searchQueries(['a', 'b'], { operator: 'or' })).results[0].itemId, 2);
});
