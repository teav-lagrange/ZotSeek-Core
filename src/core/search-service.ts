import { sourceFilter } from './index-settings';
import { boundedSetting } from './index-settings';
import { searchEngine, type SearchOptions } from './search-engine';
import { HybridSearchEngine, type HybridSearchOptions, type HybridSearchResult, type SearchDetails } from './hybrid-search';
import { checkResultAccess, excludeBooks } from './search-scope';
import { withConsistentSearch, type SearchControl } from './search-recovery';
import { getActiveModelId } from './model-registry';

declare const Zotero: any;

export interface QueryOptions extends HybridSearchOptions, SearchControl {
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
type CombinedHit = {
  best: HybridSearchResult;
  group: number;
  scores: Pick<HybridSearchResult, 'source' | 'semanticScore' | 'keywordScore' | 'rrfScore' | 'queryScores' | 'combinedScore'>;
};

function combine(groups: HybridSearchResult[][], options: QueryOptions): CombinedHit[] {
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

  const results: CombinedHit[] = [];
  for (const rows of items.values()) {
    const hits = rows.filter((row): row is HybridSearchResult => row !== null);
    if (options.operator !== 'or' && hits.length !== groups.length) continue;
    const best = hits.reduce((a, b) => component(a) >= component(b) ? a : b);
    const semantic = hits.filter(row => row.source !== 'keyword');
    const lexical = hits.filter(row => row.source === 'keyword' || row.source === 'both');
    const combinedScore = aggregate(hits.map(component), options);
    results.push({
      best,
      group: rows.indexOf(best),
      scores: {
        source: !semantic.length ? 'keyword' : lexical.length ? 'both' : 'semantic',
        semanticScore: semantic.length ? aggregate(semantic.map(component), options) : null,
        keywordScore: lexical.length ? aggregate(lexical.map(row => row.keywordScore ?? row.rrfScore), options) : null,
        combinedScore,
        rrfScore: combinedScore,
        queryScores: rows.map(row => row ? component(row) : 0),
      },
    });
  }
  results.sort((a, b) => b.scores.rrfScore - a.scores.rrfScore ||
    (options.operator === 'or' ? 0 : a.best.itemId - b.best.itemId));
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
    return withConsistentSearch(options, async vectors => {
      const multi = inputs.length > 1;
      const exactAnd = multi && operator !== 'or';
      // Each box contributes every eligible parent to AND. Only the combined
      // ranking is limited. OR and single-box searches retain their budgets.
      const perQuery = multi ? { ...opts, returnAllChunks: false,
        finalTopK: exactAnd ? Infinity : Math.max(100, opts.finalTopK) } : opts;
      const details: Array<SearchDetails | undefined> = [];
      const groups = await Promise.all(inputs.map((query, i) => {
        const defer = exactAnd ? (load: SearchDetails) => { details[i] = load; } : undefined;
        return opts.mode === 'hybrid' && smart
          ? hybrid.smartSearch(query, perQuery, vectors, defer)
          : hybrid.search(query, perQuery, vectors, defer);
      }));
      if (multi) groups.forEach(checkResultAccess);
      const selected = multi ? combine(groups, { ...opts, operator, andFormula }) : [];
      await Promise.all(details.map((load, i) => load?.(
        selected.filter(hit => hit.group === i).map(hit => hit.best),
      )));
      const matches = multi ? selected.map(({ best, scores }) => ({ ...best, ...scores })) : groups[0] ?? [];
      checkResultAccess(matches);
      const raw = matches.filter(row => row.itemId !== opts.excludeItemId)
        .map(({ libraryKey, ...row }) => row);
      return { raw, results: opts.returnAllChunks ? raw : byItem(raw) };
    }, opts.mode === 'keyword');
  }

  return {
    searchQueries,
    searchPreferences,
    // Preserve the public semantic API, including candidateFilter and passage results.
    search: (query: string, options: SearchOptions & SearchControl = {}) =>
      withConsistentSearch(options, vectors => semantic.search(query, options, vectors)),
    findSimilar: (itemId: number, options: SearchOptions & SearchControl = {}) =>
      withConsistentSearch(options, () => semantic.findSimilar(itemId, options)),
    findSimilarByIdentity: (libraryKey: string, itemKey: string, options: SearchOptions & SearchControl = {}) =>
      withConsistentSearch(options, () => semantic.findSimilarByIdentity(libraryKey, itemKey, options)),
    searchRevision: () => JSON.stringify([
      getActiveModelId(), sourceFilter(), Zotero.zotseekIndexGeneration?.value ?? 0, searchPreferences(),
    ]),
  };
}

export const searchService = createSearchService();
export type SearchAPI = typeof searchService;
