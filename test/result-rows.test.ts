import './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareResults, resultRow } from '../src/ui/result-rows';
import type { HybridSearchResult } from '../src/core/hybrid-search';
import type { SearchResult } from '../src/core/search-engine';

const record: SearchResult = {
  libraryKey: 'user', itemKey: 'RECORD01', itemPk: 1, itemId: 1,
  title: 'Apples', textSource: 'content', similarity: 0.6, pageNumber: 8, paragraphIndex: 0,
};
const keyword: HybridSearchResult = {
  itemId: 2, itemKey: 'RECORD02', title: 'Books', creators: 'Brown', year: 1998,
  semanticScore: null, keywordScore: 0.97, rrfScore: 0.01,
  semanticRank: null, keywordRank: 1, source: 'keyword', textSource: 'annotation', pageNumber: 4,
};
const data = new Map([[1, { authors: ['C', 'D'], year: 2020, title: 'Updated title' }]]);

test('enrichment, orphan labels, author order and passage location survive rendering', () => {
  assert.deepEqual(resultRow(record, data), {
    indicator: '', similarity: '60%', title: 'Updated title', authors: 'C & D',
    year: '2020', page: '≈ p. 8, ¶1', source: 'zotseek-source-content',
  });
  assert.equal(resultRow({ ...record, attachmentKey: 'BBBB3333' }, data).page, 'p. 8, ¶1');
  const orphan = resultRow({ ...record, itemId: undefined, authors: ['A', '', 'B', 'C'] }, data);
  assert.equal(orphan.title, '[Not synced] Apples');
  assert.equal(orphan.authors, 'A et al.');
  assert.equal(resultRow(keyword, data).page, 'p. 4');
  assert.equal(resultRow(undefined, data).title, '');
});

test('display uses the keyword score while sorting uses RRF when the semantic score is null', () => {
  assert.equal(resultRow(keyword, data).similarity, '97%');
  const compare = compareResults('similarity', false, data);
  assert.equal(compare(record, keyword), -1);
  const multi = { ...keyword, semanticScore: 0, queryScores: [0.33, 0.5], rrfScore: 0.92 };
  assert.equal(resultRow(multi, data).similarity, '0% (33|50)');
  assert.equal(compare(multi, keyword), 1);
});

test('sort direction, stable ties, raw titles and enriched metadata are consistent', () => {
  for (const [column, order] of Object.entries({ title: -1, year: 1, authors: 1, source: 1, unknown: 0 })) {
    const asc = compareResults(column, true, data);
    const desc = compareResults(column, false, data);
    assert.equal(asc(record, keyword), order);
    assert.equal(desc(keyword, record), order);
    assert.equal(desc(record, record), 0);
  }
  assert.equal(compareResults('title', true, data)(record, { ...keyword, title: 'APPLES' }), 0);
});

test('mixed queries display and sort by overall relevance while preserving component scores', () => {
  const mixed = { ...keyword, source: 'both' as const, semanticScore: .8, combinedScore: .2, queryScores: [.8,.2] };
  assert.equal(resultRow(mixed, data).similarity, '20% (80|20)');
  assert.equal(compareResults('similarity', false, data)(record, mixed), -1);
});
