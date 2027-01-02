import type { VectorStoreSQLite } from '../../../src/core/vector-store-sqlite';
import type { IVectorStore as Reader } from '../../../src/core/storage-factory';

export type IVectorStore = Reader & Pick<VectorStoreSQLite, 'getItemChunkProfile' | 'getIndexedInputs' |
  'getChunkTextEmbeddings' | 'getStoredDocument' | 'needsReindexByIdentity' | 'putBatch' | 'purgeOrphans'>;
