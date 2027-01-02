import { hasExcludeTag } from './index-settings';
import { waitForLibraryItems } from '../utils/library-items';
import { nativeLog } from '../utils/logger';
import { embeddingPipeline } from './embedding-pipeline';
import { getActiveModelId } from './model-registry';
import { identityFromItem, localItemIDFromIdentity, localLibraryIDFromKey } from './identity-resolver';
import type { BatchPipeline } from './indexing-batch';
import { processV34, type IndexingOptions } from './indexing-v34';
export type { IndexingOptions } from './indexing-v34';
import { withSearchPaused } from './search-activity';
import { getVectorStore, type IVectorStore } from './storage-factory';
import type { ReadScope } from './storage-types';
declare const Zotero: any;

type Logger = { info(...args: any[]): void; warn(...args: any[]): void };
export const PENDING_INDEX_SCOPE = 'zotseek.v34.bulkIndex.pendingScope';
export const RESUME_THRESHOLD = 25;

/** One admission point for writers. Automatic changes arriving during a
 * long run are coalesced by item and resolved again when the writer is free.
 */
export class IndexingEngine {
  constructor(
    private readonly pipeline: BatchPipeline & Pick<typeof embeddingPipeline, 'setModel'> &
      Partial<Pick<typeof embeddingPipeline, 'shutdown'>> = embeddingPipeline,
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
    }
    return { targets, removed, excluded, unchanged: 0 };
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
    if (!store.v34) throw new Error('Indexing requires the v34 store');
    return processV34(store.v34, logger, items, modelId, options, invalidate, pipeline, checkpoint);
  }
}

export const indexingEngine = new IndexingEngine();
