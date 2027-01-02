/**
 * Storage Factory - Provides the SQLite vector store
 *
 * Zotero attaches zotseek-core.sqlite to its own connection. Each putBatch
 * checkpoint commits its item, coverage and passage writes together.
 * See VectorStoreSQLite.putBatch: skipItemModelsFor saves successful passages
 * without upserting item_models for those items. A first partial write can
 * leave coverage absent. An existing marker stays in place.
 * put writes a single passage through separate statements. It does not
 * promise rollback of earlier statements if a later one fails.
 * deleteItem and clear remove dependent rows in explicit transactions.
 */

import { vectorStoreSQLite } from './vector-store-sqlite';
import type { IndexedInput, BatchOptions, StoredDocument, PaperEmbedding, VectorStoreStats, ItemIndexStatus, ReadScope } from './storage-types';

export type { PaperEmbedding, VectorStoreStats, ItemIndexStatus } from './storage-types';

/**
 * Storage interface that the SQLite backend implements
 */
export interface IVectorStore {
  init(): Promise<void>;

  // Identity-keyed methods (preferred)
  putBatch(embeddings: PaperEmbedding[], options?: BatchOptions): Promise<void>;
  getItemChunkProfile(libraryKey: string, itemKey: string, modelId: string): Promise<import('./index-integrity').StoredItemProfile | null>;
  listIndexedIdentities(modelId: string, includePartial?: boolean, scope?: ReadScope): Promise<Array<{ libraryKey: string; itemKey: string }>>;
  countIndexedItems(modelId: string, includePartial?: boolean, scope?: ReadScope): Promise<number>;
  countIndexedItemsWithDocumentText(modelId: string): Promise<number>;
  put(embedding: PaperEmbedding): Promise<void>;
  getByIdentity(libraryKey: string, itemKey: string): Promise<PaperEmbedding | undefined>;
  getItemChunksByIdentity(libraryKey: string, itemKey: string): Promise<PaperEmbedding[]>;
  getStoredDocument(libraryKey: string, itemKey: string, modelId: string): Promise<StoredDocument | null>;
  getChunkTextEmbeddings(libraryKey: string, itemKey: string, modelId: string, omitDocument?: boolean): Promise<Map<string, number[]>>;
  deleteItem(libraryKey: string, itemKey: string, condition?: 'if-trashed'): Promise<boolean>;
  deleteChunksForItem(libraryKey: string, itemKey: string, modelId?: string): Promise<void>;
  isIndexedByIdentity(libraryKey: string, itemKey: string): Promise<boolean>;
  needsReindexByIdentity(libraryKey: string, itemKey: string, contentHash: string, modelId?: string): Promise<boolean>;
  getChunkCountByIdentity(libraryKey: string, itemKey: string): Promise<number>;
  getIndexedInputs(identities: Array<{ libraryKey: string; itemKey: string }>, modelId?: string): Promise<Map<string, IndexedInput>>;
  getIndexedLibraryKeys(keys: string[]): Promise<Set<string>>;
  getIndexedKeys(identities: Array<{ libraryKey: string; itemKey: string }>): Promise<Set<string>>;
  getIndexStatusByIdentity(identities: Array<{libraryKey: string; itemKey: string}>): Promise<Map<string, ItemIndexStatus>>;
  getByLibraryKey(libraryKey: string): Promise<PaperEmbedding[]>;

  // Legacy id-keyed methods (deprecated, kept until call sites migrate)
  get(itemId: number): Promise<PaperEmbedding | undefined>;
  getItemChunks(itemId: number): Promise<PaperEmbedding[]>;
  deleteItemChunks(itemId: number, modelId?: string): Promise<void>;
  delete(itemId: number): Promise<boolean>;
  isIndexed(itemId: number): Promise<boolean>;
  needsReindex(itemId: number, contentHash: string): Promise<boolean>;
  getIndexStatusMap(itemIds: number[]): Promise<Map<number, ItemIndexStatus>>;
  getByLibrary(libraryId: number): Promise<PaperEmbedding[]>;

  // Model-scoped helpers
  getChunkTextsContaining(itemPks: number[], terms: string[], modelId?: string): Promise<Map<string, string>>;
  getChunkTexts(pairs: Array<{ itemPk: number; chunkIndex: number }>, modelId?: string): Promise<Map<string, string>>;
  getAllCached(libraryId?: number, modelId?: string, generation?: number): Promise<import('./embedding-cache').CachedEmbedding[]>;
  getItemsMissingModel(modelId: string, scope?: ReadScope): Promise<Array<{ libraryKey: string; itemKey: string }>>;
  deleteModelEmbeddings(modelId: string): Promise<number>;
  getCoverage(modelId: string): Promise<{ covered: number; total: number }>;
  getPerModelStats(): Promise<Array<{ modelId: string; items: number; chunks: number; storageBytes: number }>>;

  // Bulk / housekeeping
  getAll(): Promise<PaperEmbedding[]>;
  getUniqueItemIds(): Promise<number[]>;
  countOrphans(): Promise<number>;
  purgeOrphans(): Promise<number>;
  clear(): Promise<void>;
  invalidateCache(): void;
  getReclaimableBytes(): Promise<number>;
  compactDatabase(): Promise<{ beforeBytes: number; afterBytes: number }>;
  getStats(scope?: ReadScope): Promise<VectorStoreStats>;
  getMetadata(key: string): Promise<any>;
  setMetadata(key: string, value: any): Promise<void>;
  isReady(): boolean;
  close(): Promise<void>;
  /** Permanently stop this instance and detach once active writes have settled. */
  shutdown(): Promise<void>;
  getDatabasePath(): string;
}

/**
 * Get the vector store (SQLite-based)
 */
export function getVectorStore(): IVectorStore {
  return vectorStoreSQLite;
}
