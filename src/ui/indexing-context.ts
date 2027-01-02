import { getString } from '../utils/locale';
import { countRequest, type Population, type countFilters } from '../core/index-counts';
import type { Scope } from '../core/index-rows-v34';
import { formatCounts } from './index-counts';
import type { IndexingEngine } from '../core/indexing-engine';
import type { IVectorStore } from '../core/storage-factory';
import type { Logger } from '../utils/logger';

/** The plugin supplies storage and UI hooks. The engine owns selection and writes. */
export interface IndexingContext {
  logger: Pick<Logger, 'info' | 'debug' | 'warn' | 'error'>;
  ready(): Promise<IVectorStore>;
  invalidate(ids?: number[]): void;
}

export type IndexingResult = Awaited<ReturnType<IndexingEngine['process']>>;

/** A failed recount must not turn a committed operation into an indexing failure. */
export async function progressCounts(store: IVectorStore, request: Scope, population: Population,
  filters: ReturnType<typeof countFilters>, logger: IndexingContext['logger'], selection = true) {
  try {
    const { counts } = await countRequest(store, request, population, filters);
    return { text: formatCounts(counts, selection), counts };
  } catch (error) {
    logger.warn('Could not refresh item counts: ' + error);
    return { text: getString('counts-unavailable'), counts: undefined };
  }
}

/** Share the reasons between automatic indexing and the bulk progress window. */
export function extractionWarnings(result: IndexingResult): string[] {
  const warnings: string[] = [];
  if (result.retainedPdfs) warnings.push(getString('indexing-retainedPdfs', { count: result.retainedPdfs }));
  if (result.retainedSnapshots) {
    warnings.push(getString('indexing-retainedSnapshots', { count: result.retainedSnapshots }));
  }
  if (result.failedTitles.length) warnings.push(getString('indexing-completeFailed', { count: result.failedTitles.length }));
  if (result.skipped) warnings.push(getString('indexing-completeNoContent', { count: result.skipped }));
  return warnings;
}
