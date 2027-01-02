/** All entry points share one isolated v34 connection and one writer. */
import type { StableIdentity } from './identity-resolver';
import type { IndexStoreV34 } from './index-store-v34';
import type { DeletedChildParent, PaperEmbedding, VectorStoreStats, ItemIndexStatus, ReadScope, RequestRead, RequestStatus } from './storage-types';
import type { Scope } from './index-rows-v34';
import { VectorStoreV34 } from './vector-store-v34';

export { getScopeV34 } from './vector-store-v34';
export type { PaperEmbedding, VectorStoreStats, ItemIndexStatus } from './storage-types';

export interface IVectorStore {
  /** Optional for injected, read-only adapters. The production writer always uses v34. */
  readonly v34?: IndexStoreV34;
  init(): Promise<void>;
  isReady(): boolean;
  close(): Promise<void>;
  shutdown(): Promise<void>;
  getDatabasePath(): string;

  listIndexedIdentities(modelId: string, includePartial?: boolean, scope?: ReadScope,
    selection?: readonly StableIdentity[]): Promise<StableIdentity[]>;
  countIndexedItems(modelId: string, includePartial?: boolean, scope?: ReadScope): Promise<number>;
  countIndexedItemsWithDocumentText(modelId: string): Promise<number>;
  getItemChunksByIdentity(libraryKey: string, itemKey: string): Promise<PaperEmbedding[]>;
  deletedChildParents?(libraryKey: string, key: string): Promise<DeletedChildParent[]>;
  deleteItem(libraryKey: string, itemKey: string, condition?: 'if-trashed'): Promise<boolean>;
  isIndexedByIdentity(libraryKey: string, itemKey: string): Promise<boolean>;
  getIndexedLibraryKeys(keys: string[]): Promise<Set<string>>;
  getIndexStatusByIdentity(identities: StableIdentity[]): Promise<Map<string, ItemIndexStatus>>;
  getRequestStatus?(request: Scope, selection: readonly StableIdentity[], read?: RequestRead,
    libraries?: ReadonlySet<string>): Promise<readonly RequestStatus[]>;
  delete(itemId: number): Promise<boolean>;
  isIndexed(itemId: number): Promise<boolean>;

  getChunkTextsContaining(itemPks: number[], terms: string[], modelId?: string): Promise<Map<string, string>>;
  getChunkTexts(pairs: Array<{ itemPk: number; chunkIndex: number }>, modelId?: string): Promise<Map<string, string>>;
  getAllCached(libraryId?: number, modelId?: string, generation?: number): Promise<import('./embedding-cache').CachedEmbedding[]>;
  getItemsMissingModel(modelId: string, scope?: ReadScope): Promise<StableIdentity[]>;
  deleteModelEmbeddings(modelId: string): Promise<number>;
  getCoverage(modelId: string): Promise<{ covered: number; total: number }>;
  getPerModelStats(): Promise<Array<{ modelId: string; items: number; chunks: number; storageBytes: number }>>;

  clear(): Promise<void>;
  invalidateCache(): void;
  getReclaimableBytes(): Promise<number>;
  compactDatabase(): Promise<{ beforeBytes: number; afterBytes: number }>;
  getStats(scope?: ReadScope): Promise<VectorStoreStats>;
  getMetadata(key: string): Promise<string | null>;
  setMetadata(key: string, value: string): Promise<void>;
}

let store: VectorStoreV34 | undefined;

export function getVectorStore(): IVectorStore {
  return store ??= new VectorStoreV34();
}
