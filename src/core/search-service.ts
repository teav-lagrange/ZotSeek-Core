import { boundedSetting } from './index-settings';
import { searchEngine, type SearchOptions } from './search-engine';
import { HybridSearchEngine, type HybridSearchOptions, type HybridSearchResult } from './hybrid-search';
import { excludeBooks } from './search-scope';
import { withSearchAccess } from './search-activity';
import { SearchIndexError } from './embedding-cache';
import { getActiveModelId } from './model-registry';

declare const Zotero: any;

export interface QueryOptions extends HybridSearchOptions {
  autoAdjustWeights?: boolean;
  operator?: 'and' | 'or';
  andFormula?: 'min' | 'average' | 'product';
}

/** Rank evidence within one input box. An excerpt back-filled for a literal
 * match is descriptive only and never determines that match's eligibility. */
function component(row: HybridSearchResult): number {
  return row.source === 'keyword' ? row.keywordScore ?? row.rrfScore : row.semanticScore ?? 0;
}

function aggregate(values: number[], options: QueryOptions): number {
  if (options.operator === 'or') return Math.max(...values);
  switch (options.andFormula) {
    case 'average': return values.reduce((a, b) => a + b, 0) / values.length;
    case 'product': return Math.pow(values.reduce((a, b) => a * b, 1), 1 / values.length);
    default: return Math.min(...values);
  }
}

/** Keep the strongest eligible passage for each item in each input box.
 * Missing boxes affect membership, never the numerical similarity cutoff. */
function combine(groups: HybridSearchResult[][], options: QueryOptions): HybridSearchResult[] {
  const items = new Map<number, Array<HybridSearchResult | null>>();
  groups.forEach((rows, column) => {
    for (const row of rows) {
      if (row.source !== 'keyword' && !(component(row) >= (options.minSimilarity ?? 0.3))) continue;
      if (!items.has(row.itemId)) items.set(row.itemId, Array(groups.length).fill(null));
      const slots = items.get(row.itemId)!;
      const previous = slots[column];
      if (!previous || component(row) > component(previous)) slots[column] = row;
    }
  });

  const results: HybridSearchResult[] = [];
  for (const rows of items.values()) {
    const hits = rows.filter((row): row is HybridSearchResult => row !== null);
    if (options.operator !== 'or' && hits.length !== groups.length) continue;
    const best = hits.reduce((a, b) => component(a) >= component(b) ? a : b);
    const semantic = hits.filter(row => row.source !== 'keyword');
    const lexical = hits.filter(row => row.source === 'keyword' || row.source === 'both');
    const combinedScore = aggregate(hits.map(component), options);
    results.push({
      ...best,
      source: !semantic.length ? 'keyword' : lexical.length ? 'both' : 'semantic',
      semanticScore: semantic.length ? aggregate(semantic.map(component), options) : null,
      keywordScore: lexical.length ? aggregate(lexical.map(row => row.keywordScore ?? row.rrfScore), options) : null,
      combinedScore,
      rrfScore: combinedScore,
      queryScores: rows.map(row => row ? component(row) : 0),
    });
  }
  results.sort((a, b) => b.rrfScore - a.rrfScore);
  return results.slice(0, options.finalTopK ?? 20);
}

/** Keep the first position of an item and the highest scoring passage. */
function byItem(rows: HybridSearchResult[]): HybridSearchResult[] {
  const best = new Map<number, HybridSearchResult>();
  for (const row of rows) {
    const prev = best.get(row.itemId);
    if (!prev || (row.rrfScore ?? row.semanticScore ?? 0) > (prev.rrfScore ?? prev.semanticScore ?? 0)) {
      best.set(row.itemId, row);
    }
  }
  return Array.from(best.values());
}

/** Shared limits for windows and the HTTP adapters. Explicit request limits
 * take precedence, including the HTTP default of ten results.
 */
function searchPreferences() {
  const read = (key: string) => {
    try { return Zotero.Prefs.get(key, true); } catch { return undefined; }
  };
  const prefix = 'extensions.zotero.zotseek.hybridSearch.';
  const weight = read(prefix + 'semanticWeightPercent');
  const k = read(prefix + 'rrfK');
  const top = read('zotseek.topK');
  const pct = read('zotseek.minSimilarityPercent');
  return {
    topK: boundedSetting('topK', top),
    minSimilarity: boundedSetting('minSimilarityPercent', pct) / 100,
    excludeBooks: excludeBooks(),
    autoAdjustWeights: read(prefix + 'autoAdjustWeights') !== false,
    semanticWeight: Number.isInteger(weight) && weight >= 0 && weight <= 100 ? weight / 100 : 0.5,
    rrfK: Number.isSafeInteger(k) && k > 0 ? k : 60,
  };
}

// Constructed only in the main bundle. Both HTTP transports and window
// requests use this instance, including keyword-only searches without a model.
export function createSearchService(
  hybrid: Pick<HybridSearchEngine, 'smartSearch' | 'search'> = new HybridSearchEngine(searchEngine),
  semantic: Pick<typeof searchEngine, 'search' | 'findSimilar' | 'findSimilarByIdentity'> = searchEngine,
) {
  async function searchQueries(queries: string[], options: QueryOptions = {}) {
    // Copy input before yielding. A dialog can change or close during a search.
    const inputs = [...queries];
    const defaults = searchPreferences();
    const { autoAdjustWeights, operator, andFormula, ...opts } = {
      mode: 'hybrid' as const, finalTopK: defaults.topK, minSimilarity: defaults.minSimilarity,
      autoAdjustWeights: defaults.autoAdjustWeights, ...options,
    };
    const requestedWeight = options.semanticWeight;
    const manual = typeof requestedWeight === 'number' && requestedWeight >= 0 && requestedWeight <= 1;
    const smart = autoAdjustWeights && !manual;
    if (!smart) opts.semanticWeight = manual ? requestedWeight : defaults.semanticWeight;
    else delete opts.semanticWeight;
    if (opts.rrfK === undefined || !Number.isSafeInteger(opts.rrfK) || opts.rrfK <= 0) opts.rrfK = defaults.rrfK;
    return withSearchAccess(async () => {
      // A settings change outside the model picker can bypass the writer.
      const model = getActiveModelId();
      const multi = inputs.length > 1;
      // Combined rows represent items. MaxSim gives each item one slot even
      // when a single paper contains hundreds of high-scoring passages.
      const perQuery = multi
        ? { ...opts, returnAllChunks: false, finalTopK: Math.max(100, opts.finalTopK) }
        : opts;
      const groups = await Promise.all(inputs.map(query =>
        opts.mode === 'hybrid' && smart
          ? hybrid.smartSearch(query, perQuery)
          : hybrid.search(query, perQuery)
      ));
      if (opts.mode !== 'keyword' && getActiveModelId() !== model) {
        throw new SearchIndexError('Model changed during search. Please retry.');
      }
      const matches = multi ? combine(groups, { ...opts, operator, andFormula }) : groups[0] ?? [];
      const raw = opts.excludeItemId === undefined ? matches : matches.filter(row => row.itemId !== opts.excludeItemId);
      return { raw, results: opts.returnAllChunks ? raw : byItem(raw) };
    });
  }

  return {
    searchQueries,
    searchPreferences,
    // Preserve the public semantic API, including candidateFilter and passage results.
    search: (query: string, options?: SearchOptions) =>
      withSearchAccess(() => semantic.search(query, options)),
    findSimilar: (itemId: number, options?: SearchOptions) =>
      withSearchAccess(() => semantic.findSimilar(itemId, options)),
    findSimilarByIdentity: (libraryKey: string, itemKey: string, options?: SearchOptions) =>
      withSearchAccess(() => semantic.findSimilarByIdentity(libraryKey, itemKey, options)),
    searchRevision: () => JSON.stringify([getActiveModelId(), Zotero.zotseekIndexGeneration?.value, searchPreferences()]),
  };
}

export const searchService = createSearchService();
export type SearchAPI = typeof searchService;
