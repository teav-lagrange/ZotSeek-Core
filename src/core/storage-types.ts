/** Records shared by the search, indexing and storage APIs. */
import type { TextSourceType } from './text-source-type';

/** Editable inputs and document provenance for manual updates. */
export interface IndexedInput {
  title: string;
  abstract: string | null;
  summary: string[];
  notes: { text: string; noteKey?: string }[];
  wasTruncated: boolean;
  /** Digest for this model only. Partial writes still need a retry. */
  contentHash?: string;
  needsRetry?: boolean;
  hasDocument?: boolean;
  /** A verified physical page identifies the PDF to refresh. */
  pdfKey?: string;
}

export interface BatchOptions {
  replaceItems?: boolean;
  /** Stable item keys whose existing document slots were reserved. */
  preserveDocumentFor?: ReadonlySet<string>;
  skipItemModelsFor?: ReadonlySet<string>;
}

export interface StoredDocument {
  /** Partial writes have searchable passages but no model coverage row. */
  partial: boolean;
  retrySnapshot: boolean;
  passages: Array<{ index: number; text: string; attachmentKey?: string; pageNumber?: number }>;
  wasTruncated: boolean;
  pagesIndexed: number;
  pagesTotal: number;
}

export interface PaperEmbedding {
  // Internal surrogate PK (assigned by SQLite on insert). Optional on input,
  // present on output. Callers should not depend on its specific value.
  itemPk?: number;

  // STABLE identity (use these for any cross-session reference)
  libraryKey: string;       // 'user' | 'group:<groupID>'
  itemKey: string;          // Zotero 8-char key, stable across machines

  // LOCAL convenience (resolved at runtime, not stored as identity)
  itemId?: number;          // Current Zotero.Item.id for this row in this session

  chunkIndex: number;       // Position within the item. Use textSource to distinguish body and note passages.
  /** @deprecated Use libraryKey for identity. This field is populated at read
   *  time from libraryKey but is not stored in v8. Will be removed in v2.1. */
  libraryId?: number;
  title: string;
  abstract?: string;
  chunkText?: string;       // Stored passage before model-specific prefixes. The worker rejects oversized document input.
  textSource: TextSourceType;
  embedding: number[];      // Width depends on the embedding model
  modelId: string;
  indexedAt: string;
  contentHash: string;

  // Passage-level location (Phase 1: passage-level evidence linking)
  pageNumber?: number;       // 1-based page number (null for legacy/abstract-only)
  paragraphIndex?: number;   // 0-based paragraph index within page
  startChar?: number;        // Character offset in full extracted text
  endChar?: number;          // End character offset
  bbox?: string;             // JSON: [l, t, r, b] bounding box coordinates

  // Which child note this chunk was cut from (v10). Set only on 'note' chunks;
  // the stable 8-char Zotero key, never a local item ID, so the database stays
  // copyable between machines.
  noteKey?: string;
  /** Stable PDF key, only for passages read page by page. */
  attachmentKey?: string;

  // Per-item indexing status (v7) — same value across all chunks of an item.
  // Stored on the items table; populated here so putBatch can write it.
  wasTruncated?: boolean;    // True if maxChunksPerPaper limit cut off content
  pagesIndexed?: number;     // Number of distinct PDF pages with at least one chunk
  pagesTotal?: number;       // Total pages in the source PDF (0 if unknown)
}

/**
 * Per-item indexing status — used by the item-tree column to decide
 * whether to show "Indexed", "Partial", "Outdated", etc.
 */
export interface ItemIndexStatus {
  libraryKey: string;
  itemKey: string;
  // Legacy field kept for UI compatibility until item-tree-column is migrated.
  // Will be resolved at read time.
  itemId?: number;
  indexedAt: string;
  wasTruncated: boolean;
  pagesIndexed: number;
  pagesTotal: number;
  chunkCount: number;
}

export interface VectorStoreStats {
  /** Non-orphan identities in this index, including those awaiting reindexing. */
  totalPapers: number;
  /** Distinct non-orphan items with passages under at least one model. */
  indexedPapers: number;
  activeModel: string;
  coverage: { covered: number; total: number };
  totalChunks: number;
  avgChunksPerPaper: number;
  modelId: string;
  lastIndexed: Date | null;
  storageUsedBytes: number;

  // Passage-level location stats
  chunksWithLocation: number;     // Chunks that have page_number set
  locationCoveragePercent: number; // Percentage of chunks with location data
}
