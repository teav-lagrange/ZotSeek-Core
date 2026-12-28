import { searchEngine, type SearchOptions } from './search-engine';
import { HybridSearchEngine, type HybridSearchOptions, type HybridSearchResult } from './hybrid-search';
import { withSearchAccess } from './search-activity';
import { getActiveModelId } from './model-registry';

declare const Zotero: any;

export interface QueryOptions extends HybridSearchOptions {
  autoAdjustWeights?: boolean;
  operator?: 'and' | 'or';
  andFormula?: 'min' | 'average' | 'product';
  excludeItemId?: number;
}

/** One request may contain several input boxes. Combine the scores before
 * applying the user's threshold. Keep the beta's last passage per item/box.
 */
function combine(groups: HybridSearchResult[][], options: QueryOptions): HybridSearchResult[] {
  const items = new Map<number, Array<HybridSearchResult | null>>();
  groups.forEach((rows, column) => {
    for (const row of rows) {
      if (!items.has(row.itemId)) items.set(row.itemId, Array(groups.length).fill(null));
      items.get(row.itemId)![column] = row;
    }
  });

  const results: HybridSearchResult[] = [];
  for (const rows of items.values()) {
    const scores = rows.map(row => row && (row.semanticScore ?? row.rrfScore ?? 0));
    const valid = scores.filter((score): score is number => score !== null);
    const best = Math.max(...valid);
    let score = best;
    if (options.operator !== 'or') {
      if (valid.length !== groups.length) continue;
      switch (options.andFormula) {
        case 'average': score = valid.reduce((a, b) => a + b, 0) / valid.length; break;
        case 'product': score = Math.pow(valid.reduce((a, b) => a * b, 1), 1 / valid.length); break;
        default: score = Math.min(...valid);
      }
    }
    if (!(score >= (options.minSimilarity ?? 0.3))) continue;
    results.push({
      ...rows[scores.indexOf(best)]!,
      semanticScore: score,
      rrfScore: score,
      queryScores: scores.map(s => s ?? 0),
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
  const top = read('zotseek.topK');
  const pct = read('zotseek.minSimilarityPercent');
  return {
    topK: typeof top === 'number' && top > 0 ? Math.floor(top) : 20,
    minSimilarity: typeof pct === 'number' && pct >= 0 && pct <= 100 ? pct / 100 : 0.3,
    autoAdjustWeights: read('extensions.zotero.zotseek.hybridSearch.autoAdjustWeights') !== false,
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
    const { autoAdjustWeights, operator, andFormula, excludeItemId, ...opts } = {
      mode: 'hybrid' as const, finalTopK: defaults.topK, minSimilarity: defaults.minSimilarity,
      autoAdjustWeights: defaults.autoAdjustWeights, ...options,
    };
    return withSearchAccess(async () => {
      const multi = inputs.length > 1;
      const perQuery = multi ? { ...opts, finalTopK: 100, minSimilarity: 0.15 } : opts;
      const groups = await Promise.all(inputs.map(query =>
        opts.mode === 'hybrid' && autoAdjustWeights
          ? hybrid.smartSearch(query, perQuery)
          : hybrid.search(query, perQuery)
      ));
      const matches = multi ? combine(groups, { ...opts, operator, andFormula }) : groups[0] ?? [];
      const raw = excludeItemId === undefined ? matches : matches.filter(row => row.itemId !== excludeItemId);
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
