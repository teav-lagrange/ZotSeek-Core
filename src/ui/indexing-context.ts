import { getString } from '../utils/locale';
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
