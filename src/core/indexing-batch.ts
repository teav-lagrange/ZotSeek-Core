import { ServerInputError, ServerTimeoutError } from './server-embedding-client';
import { nativeLog } from '../utils/logger';
import { embeddingPipeline } from './embedding-pipeline';
import type { IVectorStore, PaperEmbedding } from './storage-factory';
import type { ExtractedChunks } from './text-extractor';
import { identityFromItem, libraryKeyFromLocalID } from './identity-resolver';
import { getActiveModelId } from './model-registry';
import { itemIdFromChunkId, planBatchWrites } from './index-integrity';
import { splitReusable, type ReuseCandidate, type StoredEmbeddings } from './embedding-reuse';

declare const Zotero: any;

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
  /** Chunks taken from the store instead of embedded (embedChunksWithReuse only). */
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
async function embedChunks(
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

/**
 * Re-index wrapper around embedChunks that reuses embeddings for chunks whose
 * text has not changed since the item was last indexed under the active
 * model. Builds reuse candidates from the same extracted batch the chunk
 * records come from, so itemId is still in scope, and only sends the
 * genuinely new/changed chunks to embedChunks.
 *
 * A batch with no stored passages for the model embeds all chunks directly.
 * A model coverage run can revisit partial writes and reuse their vectors.
 */
async function embedChunksWithReuse(
  store: IVectorStore,
  extracted: ExtractedChunks[],
  chunks: ChunkForEmbedding[],
  onProgress: (processed: number) => Promise<void> | void,
  pipeline: BatchPipeline,
): Promise<EmbedChunksResult> {
  const modelId = getActiveModelId();

  const stored: StoredEmbeddings = { modelId, byItem: new Map() };
  for (const { itemId, preservedDocument } of extracted) {
    if (stored.byItem.has(itemId)) continue;
    const item = Zotero.Items.get(itemId);
    const identity = item ? identityFromItem(item) : null;
    if (!identity) continue;
    stored.byItem.set(
      itemId,
      await store.getChunkTextEmbeddings(identity.libraryKey, identity.itemKey, modelId, !!preservedDocument)
    );
  }

  const candidates: ReuseCandidate[] = [];
  for (const e of extracted) {
    for (const chunk of e.chunks) {
      candidates.push({ id: `${e.itemId}_${chunk.index}`, itemId: e.itemId, text: chunk.text });
    }
  }

  const { toEmbed, reused } = splitReusable(candidates, stored, modelId);
  if (reused.size > 0) {
    nativeLog.debug(`Reusing ${reused.size} of ${candidates.length} embeddings; embedding ${toEmbed.length}`);
  }

  const wanted = new Set(toEmbed.map(c => c.id));
  // Count the reused chunks as already processed, otherwise the caller's
  // percentage divides progress by the unfiltered chunk count and under-reports.
  const result = await embedChunks(
    chunks.filter(c => wanted.has(c.id)),
    (processed) => onProgress(processed + reused.size), pipeline,
  );
  for (const [key, value] of reused) {
    result.embeddings.set(key, value);
  }
  result.reused = reused.size;
  // A fully reused batch never enters embedChunks' loop, so onProgress — where
  // the callers put their pause and cancel checks — would never fire and Cancel
  // would do nothing for that batch. Report completion once, unconditionally.
  await onProgress(reused.size + toEmbed.length);
  return result;
}

export interface BatchWrite {
  embeddings: PaperEmbedding[];
  /** `${libraryKey}|${itemKey}` of items written without an item_models row. */
  skipItemModelsFor: Set<string>;
  preserveDocumentFor: Set<string>;
  /** Already-indexed items with a failed chunk: nothing written, old chunks kept. */
  keptOldItemIds: Set<number>;
  /** Items written with their item_models row, i.e. now counted as indexed. */
  recordedItemIds: number[];
}

/**
 * Turn an embedded batch into the rows to write, applying the #53 rule from
 * planBatchWrites: an item with a failed chunk is never recorded as indexed.
 *
 * @param options.knownUnindexed The caller knows none of these items has
 *   coverage or passages for this model, so failed items need no lookup.
 */
async function buildBatchWrite(
  store: IVectorStore,
  extracted: ExtractedChunks[],
  result: EmbedChunksResult,
  logger: { warn(...args: any[]): void },
  logTag: string,
  options: { knownUnindexed?: boolean } = {},
): Promise<BatchWrite> {
  const libraryKeys = new Map<number, string>();
  for (const e of extracted) {
    const libraryKey = libraryKeyFromLocalID(e.libraryId);
    if (libraryKey) {
      libraryKeys.set(e.itemId, libraryKey);
    } else {
      logger.warn(`[${logTag}] Cannot resolve libraryKey for item ${e.itemId} (libraryId=${e.libraryId}); skipping`);
    }
  }

  const alreadyIndexedIds = new Set<number>();
  if (!options.knownUnindexed) {
    for (const e of extracted) {
      const libraryKey = libraryKeys.get(e.itemId);
      if (!libraryKey || !result.failedItemIds.has(e.itemId)) continue;
      // A retry can itself fail. Do not trade one set of missing pages for
      // another, even if the previous pass never wrote a coverage marker.
      if (e.preservedDocument || await store.isIndexedByIdentity(libraryKey, e.itemKey)
          || await store.getStoredDocument(libraryKey, e.itemKey, getActiveModelId())) {
        alreadyIndexedIds.add(e.itemId);
      }
    }
  }

  const plan = planBatchWrites({
    items: extracted.map(e => ({ itemId: e.itemId, chunkIds: e.chunks.map(c => `${e.itemId}_${c.index}`) })),
    embedded: new Set(result.embeddings.keys()),
    failedItemIds: result.failedItemIds,
    alreadyIndexedIds,
  });

  const out: BatchWrite = {
    embeddings: [], skipItemModelsFor: new Set(), preserveDocumentFor: new Set(),
    keptOldItemIds: plan.keptOldItemIds, recordedItemIds: [],
  };
  for (const e of extracted) {
    const libraryKey = libraryKeys.get(e.itemId);
    if (!libraryKey || plan.keptOldItemIds.has(e.itemId)) continue;
    if (e.preservedDocument) out.preserveDocumentFor.add(`${libraryKey}|${e.itemKey}`);
    // Refreshing summary and notes cannot complete a partial first pass.
    if (plan.skipItemModelsFor.has(e.itemId) || e.preservedDocument === 'partial' || e.incompletePdf) {
      out.skipItemModelsFor.add(`${libraryKey}|${e.itemKey}`);
    } else {
      out.recordedItemIds.push(e.itemId);
    }
    for (const chunk of e.chunks) {
      const id = `${e.itemId}_${chunk.index}`;
      const embedded = result.embeddings.get(id);
      if (!embedded || !plan.writeChunkIds.has(id)) continue;
      out.embeddings.push({
        itemId: e.itemId,
        chunkIndex: chunk.index,
        libraryKey,
        itemKey: e.itemKey,
        libraryId: e.libraryId,
        title: e.title,
        abstract: e.abstract || undefined,
        chunkText: chunk.text,
        textSource: chunk.type,
        embedding: embedded.embedding,
        modelId: embedded.modelId,
        indexedAt: new Date().toISOString(),
        contentHash: e.contentHash,
        pageNumber: chunk.pageNumber,
        paragraphIndex: chunk.paragraphIndex,
        noteKey: chunk.noteKey,
        attachmentKey: chunk.attachmentKey,
        startChar: chunk.startChar,
        endChar: chunk.endChar,
        wasTruncated: e.wasTruncated,
        pagesIndexed: e.pagesIndexed,
        pagesTotal: e.pagesTotal,
      });
    }
  }
  return out;
}

/** Commit one checkpoint for the model that selected the targets.
 * Even a retry of an incomplete first index may have old passages to replace.
 */
export async function writeIndexBatch(
  store: IVectorStore,
  extracted: ExtractedChunks[],
  modelId: string,
  operation: string,
  logger: { warn(...args: any[]): void },
  options: {
    knownUnindexed: boolean;
    checkpoint(): Promise<void>;
    progress(processed: number, total: number): void;
    saving(embedded: EmbedChunksResult): void;
  },
  pipeline: BatchPipeline,
): Promise<{ embedded: EmbedChunksResult; write: BatchWrite; removed: number }> {
  const chunks = extracted.flatMap(e => e.chunks.map(c => ({
    id: `${e.itemId}_${c.index}`, text: c.text, title: e.title,
  })));
  const onProgress = async (processed: number) => {
    await options.checkpoint();
    options.progress(processed, chunks.length);
  };
  // No reuse lookup for first coverage. Updates can reuse unchanged text.
  const embedded = options.knownUnindexed
    ? await embedChunks(chunks, onProgress, pipeline)
    : await embedChunksWithReuse(store, extracted, chunks, onProgress, pipeline);
  options.saving(embedded);
  for (const vector of embedded.embeddings.values()) {
    if (vector.modelId !== modelId) throw new Error('Embedding model changed during indexing');
  }

  const write = await buildBatchWrite(store, extracted, embedded, logger, operation, options);
  // A note edit, trash event or cancellation can arrive during an asynchronous
  // extraction, model request or store lookup. Recheck before the transaction.
  await options.checkpoint();
  if (getActiveModelId() !== modelId) throw new Error('Active model changed during indexing');
  const removed = new Set<number>();
  for (const row of extracted) {
    const item = Zotero.Items.get(row.itemId);
    if (item && !item.deleted && item.key === row.itemKey && item.libraryID === row.libraryId) continue;
    removed.add(row.itemId);
    write.keptOldItemIds.delete(row.itemId);
    write.skipItemModelsFor.delete(`${libraryKeyFromLocalID(row.libraryId)}|${row.itemKey}`);
  }
  if (removed.size) {
    write.embeddings = write.embeddings.filter(e => !removed.has(e.itemId!));
    write.recordedItemIds = write.recordedItemIds.filter(id => !removed.has(id));
  }
  if (write.embeddings.length) {
    await store.putBatch(write.embeddings, {
      replaceItems: true,
      preserveDocumentFor: write.preserveDocumentFor,
      skipItemModelsFor: write.skipItemModelsFor,
    });
  }
  return { embedded, write, removed: removed.size };
}
