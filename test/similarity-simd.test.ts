import { installZoteroStub } from './helpers/zotero-stub';
import { buildSync } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { installAccessibleItems } from './helpers/accessible-items';
import { test } from 'node:test';
import { SearchConditions } from './helpers/host-reads';
import assert from 'node:assert/strict';
import { simdShortlist } from '../src/core/similarity-simd';
import { SearchEngine } from '../src/core/search-engine';
import { getActiveModelId } from '../src/core/model-registry';

const options = { topK: 3, minSimilarity: -1, returnAllChunks: false };
const yieldToUI = async () => {};

function fixture(dim: number, fault?: 'read' | 'write') {
  const z = installZoteroStub({ 'zotseek.excludeBooks': false });
  z.Promise = { delay: yieldToUI };
  const vector = (score: number) => {
    const v = new Float32Array(dim);
    v[0] = score;
    v[dim - 1] = Math.sqrt(1 - score * score);
    return v;
  };
  const row = (itemPk: number, score: number, chunkIndex = 0) => ({
    libraryKey: 'user', itemPk, itemKey: String(itemPk), itemId: itemPk,
    modelId: getActiveModelId(), title: String(itemPk), textSource: 'content',
    chunkIndex, pageNumber: chunkIndex + 1, embedding: vector(score),
  });
  const rows = [
    row(1, -0.5), row(2, 0.8), row(1, 0.8, 1), row(3, 0.8000001), row(3, 0.8000002, 1),
    ...Array.from({ length: 1020 }, (_, i) => row(4 + i, -0.75)),
    row(1024, 0.7999999),
  ];
  installAccessibleItems(z, new Map(rows.map(r => ['1/' + r.itemKey, r.itemId])));
  const engine = new SearchEngine({
    isReady: () => true, init: async () => {},
    embedQuery: async () => ({ embedding: Array.from(vector(1)), modelId: getActiveModelId() }),
  } as any, {
    isReady: () => true,
    async getAllCached() {
      if (fault === 'read') throw Error('database locked');
      return rows;
    },
    getItemChunksByIdentity: async () => [1, 0.99].map(score => ({ embedding: Array.from(vector(score)) })),
    getChunkTexts: async (pairs: any[]) => {
      if (fault === 'write') z.zotseekIndexGeneration.value++;
      return new Map(pairs.map(p => [p.itemPk + ':' + p.chunkIndex, 'page ' + p.chunkIndex]));
    },
  } as any);
  return { z, vector, rows, engine };
}

for (const dim of [768, 1024]) {
  test(`SIMD preserves exact JS scores, document order, cutoffs and locations (${dim})`, async () => {
    const { z, engine, rows, vector } = fixture(dim);
    const queryEmbedding = vector(1);
    const keep = await simdShortlist([queryEmbedding], rows, options, false, yieldToUI);
    assert.ok(keep);
    assert.equal(keep[0], 0);
    assert.equal(keep[rows.length - 1], 1); // within rounding distance of the Kth score
    const search = (opts: any) => engine.search('q', { queryEmbedding, ...options, ...opts });
    for (const opts of [{}, { returnAllChunks: true }, { minSimilarity: rows[1].embedding[0] },
      { minSimilarity: -1, topK: 10, excludeItemIds: [1, 3] },
      { topK: 2, candidateFilter: (r: any) => r.itemPk !== 3 }]) {
      z.prefs.set('zotseek.simd.enabled', false);
      const reference = await search(opts);
      z.prefs.set('zotseek.simd.enabled', true);
      assert.deepEqual(await search(opts), reference);
    }
    assert.deepEqual((await search({})).map(r => r.itemPk), [3, 1, 2]);
  });

  test(`SIMD and JavaScript agree on multi-source MaxSim and its zero floor (${dim})`, async () => {
    const { z, engine } = fixture(dim);
    const similar = () => engine.findSimilarByIdentity('user', '2', { ...options, topK: 10 });
    z.prefs.set('zotseek.simd.enabled', false);
    const reference = await similar();
    assert.equal(reference.at(-1)?.similarity, 0);
    z.prefs.set('zotseek.simd.enabled', true);
    assert.deepEqual(await similar(), reference);
  });
}

test('book exclusion runs before both SIMD and JavaScript select the top candidate', async () => {
  const { z, engine } = fixture(768);
  z.prefs.set('zotseek.excludeBooks', true);
  z.Search = class extends SearchConditions {
    async search() {
      assert.equal(this.books, true);
      return [3, 1, 2];
    }
  };
  for (const enabled of [true, false]) {
    z.prefs.set('zotseek.simd.enabled', enabled);
    const rows = await engine.search('q', { minSimilarity: .5, topK: 1 });
    assert.deepEqual(rows.map(r => r.itemPk), [1024]);
  }
});

test('invalid dimensions, mixed blocks and a missing WebAssembly runtime use JavaScript', async () => {
  const { engine, rows, vector } = fixture(768);
  const shortlist = (sources: Float32Array[]) => simdShortlist(sources, rows, options, false, yieldToUI);
  assert.equal(await shortlist([new Float32Array(512)]), null);
  rows.at(-1)!.embedding = new Float32Array(1024);
  assert.equal(await shortlist([vector(1)]), null);
  rows.pop();
  const source = buildSync({
    entryPoints: ['src/core/similarity-simd.ts'], write: false, format: 'iife', globalName: 'scoring',
  }).outputFiles[0].text;
  for (const runtime of [undefined, {
    Module: WebAssembly.Module, Memory: WebAssembly.Memory,
    Instance: class { exports = { scan_f32() { throw new Error('trap'); } }; },
  }]) {
    const { simdShortlist } = runInNewContext(source + '\nscoring', { atob, WebAssembly: runtime });
    assert.equal(await simdShortlist([vector(1)], rows, options, false, yieldToUI), null);
  }
  const results = await engine.search('q', { queryEmbedding: vector(1), ...options });
  assert.deepEqual(results.map(r => r.itemPk), [3, 1, 2]);
});

test('overlapping scans keep independent workspaces and exact dense scores', async () => {
  const { z, rows, engine } = fixture(1024);
  function dense(seed: number) {
    const a = Float32Array.from({ length: 1024 }, (_, i) => Math.sin(seed * 13 + i * (seed + 1)));
    const norm = Math.hypot(...a);
    return a.map(x => x / norm);
  }
  rows.forEach((row, i) => { row.embedding = dense(i); });
  const search = (i: number) => engine.search('q', { ...options, queryEmbedding: dense(i), topK: 7 });
  z.prefs.set('zotseek.simd.enabled', false);
  const expected = await Promise.all([search(41), search(43)]);
  z.prefs.set('zotseek.simd.enabled', true);
  assert.deepEqual(await Promise.all([search(41), search(43)]), expected);
});

test('a write while reading excerpts cannot return matches from an older revision', async () => {
  const { z, vector, engine } = fixture(768, 'write');
  z.zotseekIndexGeneration = { value: 1 };
  await assert.rejects(engine.search('q', { queryEmbedding: vector(1) }), /Index changed/);
});

test('an index failure is distinct from an empty result in semantic and hybrid mode', async () => {
  const { z, engine } = fixture(768, 'read');
  z.Libraries.getAll = () => [{ libraryType: 'user', libraryID: 1 }];
  z.Search = class { addCondition() {} async search() { return []; } };
  const { HybridSearchEngine } = await import('../src/core/hybrid-search');
  const hybrid = new HybridSearchEngine(engine);
  await assert.rejects(hybrid.search('q', { mode: 'semantic' }), /database locked/);
  await assert.rejects(hybrid.search('q', { mode: 'hybrid' }), /database locked/);
});
