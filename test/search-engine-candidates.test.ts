/**
 * A search can restrict which passages compete. The restriction has to act
 * before the best passage of each paper is chosen: filtering the results
 * instead would drop a paper whose excluded passage matched best, or judge it
 * by that passage.
 */

import { installZoteroStub } from './helpers/zotero-stub'; // must come first
import { installAccessibleItems } from './helpers/accessible-items';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SearchEngine } from '../src/core/search-engine';
import { getActiveModelId } from '../src/core/model-registry';

const z = installZoteroStub({ 'zotseek.excludeBooks': false });

/** A unit vector whose similarity to the query [1, 0] is `score`. */
const scoring = (score: number) => new Float32Array([score, Math.sqrt(1 - score * score)]);

function row(itemPk: number, textSource: string, embedding: Float32Array, chunkIndex = 0, modelId = getActiveModelId()) {
  return { itemPk, itemId: itemPk * 10, libraryKey: 'user', itemKey: `KEY${itemPk}`, title: `Paper ${itemPk}`, chunkIndex, textSource, modelId, embedding };
}

const rows = [
  row(1, 'note', scoring(0.99), 0),
  row(1, 'content', scoring(0.8), 1),
  row(2, 'content', scoring(0.9)),
  row(3, 'note', scoring(0.95)),
  row(4, 'content', scoring(1), 0, 'some-other-model'),
  // A stored vector that could not be read.
  row(5, 'content', new Float32Array(0)),
];

installAccessibleItems(z, new Map(rows.map(r => ['1/' + r.itemKey, r.itemId])));
const pipeline = { isReady: () => true, embedQuery: async () => ({ embedding: [1, 0], modelId: getActiveModelId() }) };
const engine = new SearchEngine(pipeline as any, { isReady: () => true, getAllCached: async (_library: number | undefined, model: string) => rows.filter(r => r.modelId === model) } as any);

const notNotes = (c: { textSource: string }) => c.textSource !== 'note';
const summary = (r: Array<{ itemPk: number; textSource: string; similarity: number }>) =>
  r.map((x) => [x.itemPk, x.textSource, +x.similarity.toFixed(2)]);

test('a paper whose note matches best is judged by its own text', async () => {
  const r = await engine.search('q', { minSimilarity: 0, candidateFilter: notNotes });
  assert.deepEqual(summary(r), [[2, 'content', 0.9], [1, 'content', 0.8]]);
});

test('without the option nothing changes', async () => {
  const r = await engine.search('q', { minSimilarity: 0 });
  assert.deepEqual(r.map((x) => x.itemPk), [1, 3, 2]);
});

test('the filter also applies when every passage is returned', async () => {
  const r = await engine.search('q', { minSimilarity: 0, returnAllChunks: true, candidateFilter: notNotes });
  assert.deepEqual(summary(r), [[2, 'content', 0.9], [1, 'content', 0.8]]);
});
