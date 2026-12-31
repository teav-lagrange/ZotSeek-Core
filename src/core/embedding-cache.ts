/**
 * The in-memory copy of the index that search reads.
 *
 * Loading a large library can take seconds and gigabytes. Each cache keeps
 * its own rows with no time limit. Every write path must call invalidate().
 * The shared generation counts invalidations, including after a rollback
 * or leaving a group. If an invalidation is missed, a later one still
 * forces the next read to reload stale rows without restarting Zotero.
 *
 * The main plugin owns the cache. Dialogs use its API. Concurrent requests
 * share a pending load. The generation also invalidates cached dialog results
 * and protects against overlapping plugin lifetimes during a reload.
 */

import { checkGeneration, IndexChangedError, type IndexGeneration } from './index-revision';
export { SearchIndexError, type IndexGeneration } from './index-revision';
import type { TextSourceType } from './text-source-type';

export interface CachedEmbedding {
  itemPk: number;
  libraryKey: string;
  itemKey: string;
  /** @deprecated Compatibility field: current local Zotero ID, or -1 for orphans. */
  itemId?: number;
  chunkIndex: number;
  title: string;
  textSource: TextSourceType;
  modelId: string;
  embedding: Float32Array;
  pageNumber?: number;
  paragraphIndex?: number;
  noteKey?: string;
  attachmentKey?: string;
}

/** No model means an explicit, all-model diagnostic read. */
export interface CacheScope {
  modelId?: string;
  libraryKey?: string;
}

interface Load {
  scope: CacheScope;
  generation: number;
  promise: Promise<CachedEmbedding[]>;
}

function covers(have: CacheScope, want: CacheScope): boolean {
  return have.modelId === want.modelId &&
    (have.libraryKey === undefined || have.libraryKey === want.libraryKey);
}

export class EmbeddingCache {
  private cached?: { scope: CacheScope; generation: number; rows: CachedEmbedding[] };
  private pending?: Load;

  constructor(
    private load: (scope: CacheScope) => Promise<CachedEmbedding[]>,
    private resolveIds: (rows: CachedEmbedding[]) => void,
    private generation: IndexGeneration = { value: 0 },
  ) {}

  // A scored search owns its revision and retries the whole request. Direct
  // diagnostic reads can still refresh a stale load once on their own.
  async get(scope: CacheScope = {}, expected?: number): Promise<CachedEmbedding[]> {
    let retries = 0;
    for (;;) {
      const current = expected ?? this.generation.value;
      checkGeneration(this.generation, current);
      if (this.cached?.generation === current && covers(this.cached.scope, scope)) {
        return this.resolve(this.cached.rows, this.cached.scope, scope);
      }
      // Never start a second large allocation while another load is running.
      // An incompatible waiter must recheck its own scope, even after failure.
      if (this.pending && (this.pending.generation !== current || !covers(this.pending.scope, scope))) {
        await this.pending.promise.catch(() => {});
        continue;
      }
      this.cached = undefined;
      const load = this.pending ??= { scope, generation: current, promise: this.load(scope) };
      let rows: CachedEmbedding[];
      try {
        rows = await load.promise;
      } finally {
        if (this.pending === load) this.pending = undefined;
      }
      if (load.generation !== this.generation.value) {
        if (expected === undefined && retries++ === 0) continue;
        throw new IndexChangedError();
      }
      checkGeneration(this.generation, current);
      this.cached = { scope: load.scope, generation: current, rows };
      return this.resolve(rows, load.scope, scope);
    }
  }

  invalidate(): void {
    this.generation.value++;
    this.cached = undefined;
  }

  private resolve(rows: CachedEmbedding[], have: CacheScope, want: CacheScope): CachedEmbedding[] {
    const selected = have.libraryKey === want.libraryKey ? rows : rows.filter(r => r.libraryKey === want.libraryKey);
    // A group can finish syncing without a write to the index.
    const unresolved = selected.filter(r => r.itemId === undefined || r.itemId < 0);
    if (unresolved.length > 0) this.resolveIds(unresolved);
    return selected;
  }
}
