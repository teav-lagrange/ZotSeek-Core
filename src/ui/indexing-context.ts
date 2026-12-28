import type { IndexingEngine } from '../core/indexing-engine';
import type { IVectorStore } from '../core/storage-factory';
import type { Logger } from '../utils/logger';

/** The plugin supplies storage and UI hooks. The engine owns selection and writes. */
export interface IndexingContext {
  logger: Pick<Logger, 'info' | 'debug' | 'warn' | 'error'>;
  ready(): Promise<IVectorStore>;
  invalidate(ids: number[]): void;
}

export type IndexingResult = Awaited<ReturnType<IndexingEngine['process']>>;
