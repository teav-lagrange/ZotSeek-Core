/** Frozen v33 regression fixture. Only the test suite uses this path. */
import { ServerInputError, ServerTimeoutError } from '../../../src/core/server-embedding-client';
import { nativeLog } from '../../../src/utils/logger';
import { embeddingPipeline } from '../../../src/core/embedding-pipeline';
import type { IVectorStore } from './store';
import type { PaperEmbedding } from '../../../src/core/storage-factory';
import type { ExtractedChunks } from '../../../src/core/text-extractor';
import { identityFromItem, libraryKeyFromLocalID } from '../../../src/core/identity-resolver';
import { getActiveModelId } from '../../../src/core/model-registry';
import { itemIdFromChunkId, planBatchWrites } from '../../../src/core/index-integrity';
import { splitReusable, type ReuseCandidate, type StoredEmbeddings } from '../../../src/core/embedding-reuse';

declare const Zotero: any;

interface ChunkForEmbedding { id: string; text: string; title: string; }
import { embedChunks, type BatchPipeline, type EmbedChunksResult } from '../../../src/core/indexing-batch';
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
  /** Skip the item_models write for these `libraryKey|itemKey` pairs. */
  skipItemModelsFor: Set<string>;
  preserveDocumentFor: Set<string>;
  /** Failed retries that keep the previous passages and any coverage marker. */
  keptOldItemIds: Set<number>;
  /** Items scheduled for an item_models write. */
  recordedItemIds: number[];
}

/**
 * Plan passage writes and coverage separately. Failed embeddings, incomplete
 * PDFs and preserved partial documents cannot advance coverage.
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
