import { hasExcludeTag } from './index-settings';
import { waitForLibraryItems } from '../utils/library-items';
import { nativeLog } from '../utils/logger';
import { embeddingPipeline } from './embedding-pipeline';
import { getActiveModelId } from './model-registry';
import { identityFromItem, localItemIDFromIdentity, localLibraryIDFromKey } from './identity-resolver';
import { textExtractor, type ExtractedChunks, type ExtractionProgress } from './text-extractor';
import {
  filterReindexTargets, indexedSources, warnFailedPdf, selectManualChanges, type IndexedSource, type ManualUpdates,
} from './indexing-targets';
import { writeIndexBatch, type BatchPipeline, type BatchWrite, type EmbedChunksResult } from './indexing-batch';
import { withSearchPaused } from './search-activity';
import { getVectorStore, type IVectorStore } from './storage-factory';
import type { ReadScope } from './storage-types';
import type { IndexingMode } from '../utils/chunker';

declare const Zotero: any;

type Logger = { info(...args: any[]): void; warn(...args: any[]): void };
type Batch = { number: number; total: number; start: number; items: any[] };
export type IndexingOptions = {
  updates?: ManualUpdates;
  onStart?(batch: Batch): void;
  onExtract?(batch: Batch, progress: ExtractionProgress): void;
  onEmbedding?(batch: Batch, total: number): void;
  onProgress?(batch: Batch, processed: number, total: number): void;
  onSaving?(batch: Batch, embedded: EmbedChunksResult): void;
  onCommit?(batch: Batch, write: BatchWrite): void;
  checkpoint?(): Promise<void>;
} & (
  | { kind: 'bulk' | 'backfill' | 'auto' | 'model'; mode: IndexingMode }
  | { kind: 'repair'; extract(batch: Batch): Promise<ExtractedChunks[]> }
);

const CHECKPOINT_SIZE = 10;
export const PENDING_INDEX_SCOPE = 'zotseek.bulkIndex.pendingScope';
export const RESUME_THRESHOLD = 25;

/** A read failure must never displace a stored document. New items can
 * still contribute a summary and individually verified pages. */
function readablePassages(
  raw: ExtractedChunks[], sources: ReadonlyMap<number, IndexedSource> | undefined,
  stats: { failedTitles: string[]; retainedPdfs: number }, logger: Logger,
) {
  const readable: ExtractedChunks[] = [];
  for (const row of raw) {
    if (row.pendingReplacement) {
      stats.failedTitles.push(row.title);
      logger.warn(`Item ${row.itemId}: previous PDF removed. Retry when the replacement PDF is available.`);
    } else if (row.unavailablePdfKey || row.incompletePdf || row.failedPages?.length) {
      const prior = sources?.get(row.itemId);
      // A retry can add the first verified pages to a pending summary.
      // Keep everything intact if it still yields only the same summary.
      if (row.unavailablePdfKey || (prior && (prior.hasDocument || !prior.needsRetry || !row.pagesIndexed))) {
        warnFailedPdf(row, logger);
        stats.retainedPdfs++;
        continue;
      }
      if (row.incompletePdf) {
        stats.failedTitles.push(row.title);
        warnFailedPdf(row, logger, true);
      }
    }
    readable.push(row);
  }
  return readable;
}

/** One admission point for writers. Automatic changes arriving during a
 * long run are coalesced by item and resolved again when the writer is free.
 */
export class IndexingEngine {
  constructor(
    private readonly pipeline: BatchPipeline & Pick<typeof embeddingPipeline, 'setModel'> &
      Partial<Pick<typeof embeddingPipeline, 'shutdown'>> = embeddingPipeline,
    private readonly extractor: Pick<typeof textExtractor, 'extractChunksFromItems'> = textExtractor,
  ) {}

  private active = false;
  private closed = false;
  private pending = new Set<number>();
  private cleanups: Array<() => Promise<void>> = [];
  private automatic?: (items: any[]) => Promise<void>;

  get busy(): boolean { return this.active; }
  get stopped(): boolean { return this.closed; }

  /** Seal the writer before interrupting inference. The store drains transactions separately. */
  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending.clear();
    this.automatic = undefined;
    this.cleanups.length = 0;
    this.pipeline.shutdown?.();
  }

  checkRunning(): void {
    if (this.closed) throw new Error('Indexing interrupted by plugin shutdown');
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    this.checkRunning();
    if (this.active) throw new Error('Indexing already in progress');
    this.active = true;
    try {
      return await task();
    } finally {
      // Notifier callbacks can be nested in an active transaction. Drain
      // deferred deletions before a queued automatic update can reindex them.
      try {
        while (this.cleanups.length) {
          const batch = this.cleanups.splice(0);
          await withSearchPaused(async () => {
            for (const cleanup of batch) {
              if (this.closed) break;
              try { await cleanup(); }
              catch (error) { nativeLog.debug('Deferred cleanup failed: ' + error); }
            }
          });
        }
      } finally {
        this.active = false;
        this.flush();
      }
    }
  }

  async auto(items: any[], task: (items: any[]) => Promise<void>): Promise<void> {
    if (this.closed || !items.length) return;
    if (!this.active) return this.run(() => task(items));
    this.automatic = task;
    for (const item of items) if (item?.id != null) this.pending.add(item.id);
  }

  private flush(): void {
    const task = this.automatic;
    if (!this.pending.size || !task) return;
    const ids = [...this.pending];
    this.pending.clear();
    this.automatic = undefined;
    setTimeout(async () => {
      if (this.closed) return;
      try {
        const items: any[] = await Zotero.Items.getAsync(ids);
        await this.auto(items.filter(i => i && !i.deleted && !i.isNote() && !i.isAttachment()), task);
      } catch (e) {
        nativeLog.debug('Deferred auto-index failed: ' + e);
      }
    }, 0);
  }

  /** Disruptive changes wait for active queries. Normal indexing shares
   * the initialized model with searches and never resets the worker.
   */
  maintain<T>(task: () => Promise<T>): Promise<T> {
    return this.run(() => withSearchPaused(() => {
      this.checkRunning();
      return task();
    }));
  }

  /** A notifier must be able to return while its enclosing writer is active. */
  async cleanup(task: () => Promise<void>): Promise<void> {
    if (this.closed) return;
    if (this.active) this.cleanups.push(task);
    else await this.maintain(task);
  }

  purgeOrphans(store: IVectorStore): Promise<number> {
    return this.maintain(() => store.purgeOrphans());
  }

  removeItems(store: IVectorStore, ids: number[]): Promise<number> {
    return this.maintain(async () => {
      let removed = 0;
      for (const id of new Set(ids)) {
        if (await store.delete(id)) removed++;
      }
      return removed;
    });
  }

  clear(store: IVectorStore): Promise<void> {
    return this.maintain(() => store.clear());
  }

  compact(store: IVectorStore) {
    return this.maintain(() => store.compactDatabase());
  }

  setModel(id: string): Promise<void> {
    return this.maintain(() => this.pipeline.setModel(id));
  }

  removeModel(id: string, remove: () => Promise<void>): Promise<void> {
    return this.maintain(async () => {
      if (id === getActiveModelId()) throw new Error('Cannot remove the active model');
      await remove();
      await getVectorStore().deleteModelEmbeddings(id);
    });
  }

  async prepareBulk(store: IVectorStore, modelId: string, checkpoint: () => Promise<void>, rebuild: boolean) {
    this.checkRunning();
    if (!this.active) throw new Error('Bulk indexing requires an active writer');
    await this.pipeline.init();
    this.checkRunning();
    await checkpoint();
    if (!rebuild) return;
    await withSearchPaused(async () => {
      await checkpoint();
      this.checkRunning();
      if (modelId !== getActiveModelId() || modelId !== this.pipeline.getModelId()) {
        throw new Error('Active model changed before rebuilding');
      }
      await store.clear();
    });
  }

  async select(store: IVectorStore, items: any[], kind: 'bulk' | 'backfill' | 'rebuild' | 'auto' | 'model', checkpoint?: () => Promise<void>) {
    this.checkRunning();
    await waitForLibraryItems(items.map(item => item?.libraryID));
    this.checkRunning();
    const targets: any[] = [];
    const identities: Array<{ libraryKey: string; itemKey: string }> = [];
    const seen = new Set<string>();
    let excluded = 0, removed = 0;
    for (const item of items) {
      const identity = item && identityFromItem(item);
      if (identity) {
        const key = `${identity.libraryKey}|${identity.itemKey}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      if (!item || item.deleted) { removed++; continue; }
      if (hasExcludeTag(item)) { excluded++; continue; }
      if (!identity) continue;
      targets.push(item);
      if (kind === 'bulk') identities.push(identity);
    }
    if (kind === 'bulk') {
      const changes = await selectManualChanges(store, targets, identities, checkpoint);
      return { ...changes, removed, excluded, unchanged: targets.length - changes.targets.length };
    }
    return { targets, removed, excluded, updates: undefined, unchanged: 0 };
  }

  async missingCoverage(store: IVectorStore, modelId: string, scope?: ReadScope) {
    const missing = await store.getItemsMissingModel(modelId, scope);
    await waitForLibraryItems(missing.map(id => localLibraryIDFromKey(id.libraryKey)));
    const items = missing.map(identity => {
      const id = localItemIDFromIdentity(identity);
      return id == null ? null : Zotero.Items.get(id);
    });
    const { targets } = await this.select(store, items, 'model');
    return { missing: missing.length, targets };
  }

  /** Every path shares checkpointing, the selected model, extraction,
   * embedding reuse, partial-write rules and the same atomic replacement.
   * Repair supplies its own extraction policy based on the stored profile.
   */
  async process(
    store: IVectorStore, logger: Logger, items: any[], modelId: string,
    options: IndexingOptions, invalidate: (ids: number[]) => void,
    pipeline: BatchPipeline = this.pipeline,
  ) {
    this.checkRunning();
    if (!this.active) throw new Error('Indexing requires an active writer');
    const checkpoint = async () => {
      this.checkRunning();
      await options.checkpoint?.();
      this.checkRunning();
      if (modelId !== getActiveModelId()) throw new Error('Active model changed during indexing');
    };
    const stats = {
      recorded: 0, chunks: 0, failed: 0, skipped: 0, removed: 0, unchanged: 0, retainedPdfs: 0, retainedSnapshots: 0, reused: 0,
      truncated: [] as string[], failedTitles: [] as string[],
    };
    const total = Math.ceil(items.length / CHECKPOINT_SIZE);
    for (let start = 0; start < items.length; start += CHECKPOINT_SIZE) {
      await checkpoint();
      const batch = { start, number: 1 + start / CHECKPOINT_SIZE, total, items: items.slice(start, start + CHECKPOINT_SIZE) };
      options.onStart?.(batch);
      const failuresBefore = stats.failedTitles.length;
      const sources = options.kind === 'repair' ? undefined : await indexedSources(store, batch.items, modelId, options.updates);
      // Missing model coverage can include a partial first pass. Refresh
      // those items like Update so an abstract pass cannot erase PDF pages.
      const updates = options.kind === 'model' ? sources : options.updates;
      const bulkOrModel = options.kind === 'bulk' || options.kind === 'model';
      const refresh = bulkOrModel && batch.items.some(item => updates?.has(item.id));
      const knownUnindexed = bulkOrModel && !refresh;
      const overwrite = refresh || options.kind === 'auto' || options.kind === 'backfill';
      this.checkRunning();
      const raw = options.kind === 'repair' ? await options.extract(batch)
        : await this.extractor.extractChunksFromItems(batch.items, options.mode, undefined, progress => {
          this.checkRunning();
          if (progress.status === 'error') stats.failedTitles.push(progress.currentTitle);
          options.onExtract?.(batch, progress);
        }, sources);
      this.checkRunning();
      // Failed extractions have a separate warning. Only count empty input here.
      stats.skipped += batch.items.length - raw.length - (stats.failedTitles.length - failuresBefore);
      const readable = readablePassages(raw, sources, stats, logger);
      let extracted = readable;
      if (overwrite) {
        const filtered = await filterReindexTargets(store, readable, options.mode, logger, updates, sources);
        extracted = filtered.targets;
        stats.unchanged += filtered.unchanged;
        stats.retainedPdfs += filtered.retainedPdfs;
        stats.retainedSnapshots += filtered.retainedSnapshots;
      }
      await checkpoint();
      if (!extracted.length) continue;
      options.onEmbedding?.(batch, extracted.reduce((n, item) => n + item.chunks.length, 0));
      for (const item of extracted) {
        if (item.wasTruncated) {
          stats.truncated.push(item.title);
          logger.warn('Truncated at chunk limit for item ' + item.itemId);
        }
      }
      const { write, embedded, removed } = await writeIndexBatch(store, extracted, modelId, options.kind, logger, {
        knownUnindexed,
        checkpoint,
        progress: (processed, n) => options.onProgress?.(batch, processed, n),
        saving: result => options.onSaving?.(batch, result),
      }, pipeline);
      this.checkRunning();
      options.onCommit?.(batch, write);
      invalidate(extracted.map(e => e.itemId));
      stats.recorded += write.recordedItemIds.length;
      stats.chunks += write.embeddings.length;
      stats.failed += embedded.failedChunks;
      stats.reused += embedded.reused;
      stats.removed += removed;
      if (embedded.failedChunks) {
        logger.warn(`${options.kind}: ${embedded.failedChunks} chunks failed in ${[...embedded.failedItems].join(', ')}`);
      }
    }
    return stats;
  }
}

export const indexingEngine = new IndexingEngine();
