/** Display values and sorting rules shared by both results dialogs. */
import type { HybridSearchResult } from '../core/hybrid-search';
import type { SearchResult } from '../core/search-engine';
import type { TextSourceType } from '../core/text-source-type';
import { getString } from '../utils/locale';

export type AnySearchResult = SearchResult | HybridSearchResult;
export interface ResultMetadata {
  title?: string;
  authors?: string[] | string;
  year?: number;
}
type Metadata = ReadonlyMap<number, ResultMetadata>;

function isHybrid(row: AnySearchResult): row is HybridSearchResult {
  return 'rrfScore' in row || 'source' in row;
}

const indicators = { both: '🔗', semantic: '🧠', keyword: '🔤' };
const labels: Record<TextSourceType, string> = {
  abstract: 'source-abstract', fulltext: 'source-fulltext', title_only: 'source-title',
  summary: 'source-abstract', methods: 'source-methods', findings: 'source-results',
  content: 'source-content', note: 'source-note', annotation: 'source-annotation',
};

export function formatSource(source?: TextSourceType): string {
  const key = source && labels[source];
  return key ? getString(key) : '';
}

/**
 * "p. 8, ¶3" for a passage, "p. 8" when the paragraph is unknown, as it is for
 * an annotation (issue #65): defaulting the paragraph to the first claimed a
 * position the result does not have.
 */
export function formatLocation(pageNumber: number, paragraphIndex?: number): string {
  return paragraphIndex === undefined || paragraphIndex === null
    ? `p. ${pageNumber}`
    : `p. ${pageNumber}, ¶${paragraphIndex + 1}`;
}

function formatAuthors(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const names = value.filter(name => typeof name === 'string' && name.trim());
  return names.length > 2 ? `${names[0]} et al.` : names.join(' & ');
}

function metadata(row: AnySearchResult, data: Metadata) {
  return row.itemId === undefined ? undefined : data.get(row.itemId);
}

function authors(row: AnySearchResult, data: Metadata): string {
  if (isHybrid(row)) return row.creators || '';
  return formatAuthors(metadata(row, data)?.authors || row.authors);
}

function year(row: AnySearchResult, data: Metadata): number {
  return (isHybrid(row) ? row.year : metadata(row, data)?.year || row.year) || 0;
}

export function displayScore(row: AnySearchResult): number | null {
  return isHybrid(row) ? row.combinedScore ?? row.semanticScore ?? row.keywordScore : row.similarity;
}

function formatScore(row: AnySearchResult): string {
  const score = displayScore(row);
  if (score === null) return '—';
  const main = Math.round(score * 100) + '%';
  if (!isHybrid(row) || !row.queryScores || row.queryScores.length <= 1) return main;
  return `${main} (${row.queryScores.map(s => Math.round(s * 100)).join('|')})`;
}

export function resultRow(row: AnySearchResult | undefined, data: Metadata): Record<string, string> {
  if (!row) return { indicator: '', similarity: '', title: '', authors: '', year: '', source: '' };
  const title = (isHybrid(row) ? row.title : metadata(row, data)?.title || row.title) || 'Untitled';
  return {
    indicator: isHybrid(row) ? indicators[row.source] || '' : '',
    similarity: formatScore(row),
    title: row.itemId === undefined ? '[Not synced] ' + title : title,
    authors: authors(row, data),
    year: String(year(row, data) || ''),
    page: row.pageNumber ? formatLocation(row.pageNumber, row.paragraphIndex) : '—',
    source: formatSource(row.textSource),
  };
}

// Preserve sorting by the original title and by RRF for keyword-only hits.
// Display text may use an enriched title or the keyword score instead.
function keyForColumn(column: string, data: Metadata): (r: AnySearchResult) => string | number {
  switch (column) {
    case 'similarity': return r => isHybrid(r) ? r.combinedScore ?? r.semanticScore ?? r.rrfScore : r.similarity;
    case 'title': return r => r.title?.toLowerCase() || '';
    case 'year': return r => year(r, data);
    case 'authors': return r => authors(r, data).toLowerCase();
    case 'source': return r => r.textSource || '';
    default: return () => 0;
  }
}

export function compareResults(column: string, ascending: boolean, data: Metadata) {
  const key = keyForColumn(column, data);
  const direction = ascending ? 1 : -1;
  return (a: AnySearchResult, b: AnySearchResult): number => {
    const left = key(a);
    const right = key(b);
    if (left < right) return -direction;
    if (left > right) return direction;
    return 0;
  };
}
