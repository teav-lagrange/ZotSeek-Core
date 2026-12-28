/**
 * The in-memory copy of the index that search reads.
 *
 * Reading it takes seconds and gigabytes on a large library, so it is kept
 * until something writes to the index. Nothing expires it: every write path has
 * to call invalidate(), or searches stay wrong until Zotero restarts.
 *
 * The main plugin owns the cache. Dialogs use its API. Concurrent requests
 * share a pending load. The generation also invalidates cached dialog results
 * and protects against overlapping plugin lifetimes during a reload.
 */

import type { TextSourceType } from './vector-store-sqlite';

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
}

/** Raised by every write, through whichever cache. */
export interface IndexGeneration {
  value: number;
}

export class EmbeddingCache {
  /** The generation `rows` and `pending` belong to. */
  private loadedAt = 0;
  private rows: CachedEmbedding[] | null = null;
  private pending: Promise<CachedEmbedding[]> | null = null;

  constructor(
    private load: () => Promise<CachedEmbedding[]>,
    private resolveIds: (rows: CachedEmbedding[]) => void,
    private generation: IndexGeneration = { value: 0 },
  ) {}

  async get(): Promise<CachedEmbedding[]> {
    // Written to through another cache: let go of the old rows before reading
    // the new ones, rather than hold on to both. A load that was overtaken
    // while still running stays in memory until it finishes.
    if (this.loadedAt !== this.generation.value) this.drop();
    const rows = this.rows ?? await (this.pending ?? this.startLoad());
    // A paper with no local item when it was read (not synced yet, group not
    // joined) can gain one without any write to the index.
    const unresolved = rows.filter((r) => r.itemId === undefined || r.itemId < 0);
    if (unresolved.length > 0) this.resolveIds(unresolved);
    return rows;
  }

  invalidate(): void {
    this.generation.value++;
    this.drop();
  }

  private drop(): void {
    this.rows = null;
    this.pending = null;
  }

  private startLoad(): Promise<CachedEmbedding[]> {
    const generation = this.generation.value;
    this.loadedAt = generation;
    const pending = this.load().then(
      (rows) => {
        // Overtaken by a write: good enough for those already waiting, not to keep.
        if (generation === this.generation.value) {
          this.rows = rows;
          this.pending = null;
        }
        return rows;
      },
      (error) => {
        if (generation === this.generation.value) this.pending = null;
        throw error;
      },
    );
    this.pending = pending;
    return pending;
  }
}
