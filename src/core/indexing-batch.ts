import { ServerInputError, ServerTimeoutError } from './server-embedding-client';
import { nativeLog } from '../utils/logger';
import { embeddingPipeline } from './embedding-pipeline';
import { getActiveModelId } from './model-registry';
import { itemIdFromChunkId } from './index-integrity';


interface ChunkForEmbedding { id: string; text: string; title: string; }
export type BatchPipeline = Pick<typeof embeddingPipeline,
  'init' | 'getModelId' | 'isServerBacked' | 'embedDocuments' | 'embed'>;

export interface EmbedChunksResult {
  embeddings: Map<string, { embedding: number[]; modelId: string }>;
  failedChunks: number;
  /** Titles, for the progress popup and the log. */
  failedItems: Set<string>;
  /** Items with at least one failed chunk (#53): never recorded as indexed. */
  failedItemIds: Set<number>;
  /** Chunks taken from the store instead of embedded. */
  reused: number;
}

// One HTTP request carries up to this many chunks on the server runtime.
const SERVER_EMBED_GROUP = 32;

/**
 * Embed a list of chunks with the active pipeline. All indexing operations use this implementation.
 *
 * Worker runtime: per-chunk with one retry; a chunk that fails twice is
 * skipped and reported (embedding compute is local, failures are per-chunk).
 *
 * Server runtime: isolate rejected inputs while keeping the same model.
 * Connection, authentication and protocol failures abort the checkpoint.
 *
 * onProgress(processed) runs after each chunk (worker) or group (server);
 * it may throw (e.g. 'Cancelled by user') to abort the run.
 */
export async function embedChunks(
  chunks: ChunkForEmbedding[],
  onProgress: (processed: number) => Promise<void> | void,
  pipeline: BatchPipeline,
): Promise<EmbedChunksResult> {
  const embeddings = new Map<string, { embedding: number[]; modelId: string }>();
  let failedChunks = 0;
  const failedItems = new Set<string>();
  const failedItemIds = new Set<number>();

  // A fully reusable batch should also work when the server is offline.
  if (chunks.length) {
    await pipeline.init();
    if (pipeline.getModelId() !== getActiveModelId()) throw new Error('Unexpected embedding model');
  }
  if (pipeline.isServerBacked()) {
    const modelId = pipeline.getModelId();
    let processed = 0;
    async function submit(group: ChunkForEmbedding[]): Promise<void> {
      let vectors: number[][];
      try {
        vectors = await pipeline.embedDocuments(group.map(c => c.text));
      } catch (error) {
        // A timeout may mean the group is too large for this machine.
        // Stop once a small group also times out. Never mark it as bad text.
        const slow = error instanceof ServerTimeoutError && group.length > 8;
        if (!(error instanceof ServerInputError) && !slow) throw error;
        if (group.length > 1) {
          const mid = Math.floor(group.length / 2);
          await onProgress(processed);
          await submit(group.slice(0, mid));
          await submit(group.slice(mid));
          return;
        }
        const [chunk] = group;
        failedChunks++;
        failedItems.add(chunk.title);
        failedItemIds.add(itemIdFromChunkId(chunk.id));
        nativeLog.debug(`Server rejected chunk ${chunk.id}: ${error.message}`);
        await onProgress(++processed);
        return;
      }
      if (vectors.length !== group.length || vectors.some(v => !v?.length)) {
        throw new Error('Incomplete embedding batch');
      }
      group.forEach((c, j) => embeddings.set(c.id, { embedding: vectors[j], modelId }));
      processed += group.length;
      await onProgress(processed);
    }
    for (let i = 0; i < chunks.length; i += SERVER_EMBED_GROUP) {
      await submit(chunks.slice(i, i + SERVER_EMBED_GROUP));
    }
    return { embeddings, failedChunks, failedItems, failedItemIds, reused: 0 };
  }

  // An empty result is a failure like a thrown one: before #53 it dropped the
  // chunk silently while the item was still recorded as fully indexed.
  const embedOnce = async (text: string) => {
    const result = await pipeline.embed(text);
    if (!result?.embedding?.length) throw new Error('the pipeline returned no embedding');
    return result;
  };

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    try {
      embeddings.set(chunk.id, await embedOnce(chunk.text));
    } catch (embedException: any) {
      // A terminated worker must not be retried as a bad chunk.
      await onProgress(i);
      // Retry once before giving up on this chunk
      try {
        nativeLog.debug(`Embedding failed for chunk ${chunk.id}, retrying: ${embedException?.message || embedException}`);
        await new Promise(resolve => setTimeout(resolve, 500));
        embeddings.set(chunk.id, await embedOnce(chunk.text));
      } catch {
        failedChunks++;
        failedItems.add(chunk.title);
        failedItemIds.add(itemIdFromChunkId(chunk.id));
        nativeLog.debug(`Skipping chunk ${chunk.id} after retry failure: ${embedException?.message || embedException}`);
      }
    }
    await onProgress(i + 1);
    // Yield to UI thread periodically
    if ((i + 1) % 5 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
  return { embeddings, failedChunks, failedItems, failedItemIds, reused: 0 };
}
