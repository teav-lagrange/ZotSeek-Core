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
  // Both sets use libraryKey|itemKey.
  /** Keep existing document passages when replacing summaries and notes. */
  preserveDocumentFor?: ReadonlySet<string>;
  /** Leave any existing item_models row unchanged. */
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
  itemPk?: number;          // SQLite row ID within this index
  libraryKey: string;       // Together with itemKey, identifies the item across rebuilds
  itemKey: string;
  itemId?: number;          // Local Zotero ID resolved at read time
  chunkIndex: number;       // Zero-based position within an item and model. Gaps are possible.
  /** @deprecated Use libraryKey. This local ID is resolved at read time. */
  libraryId?: number;
  title: string;
  abstract?: string;
  chunkText?: string;       // Stored passage before model-specific prefixes
  textSource: TextSourceType;
  embedding: number[];      // Width depends on the embedding model
  modelId: string;
  // Reads take these two fields from the shared items snapshot.
  indexedAt: string;
  contentHash: string;

  pageNumber?: number;       // One-based, possibly estimated without a PDF key
  paragraphIndex?: number;   // Zero-based within the page or fallback text
  startChar?: number;        // Approximate UTF-16 offset in fallback text, inclusive
  endChar?: number;          // Exclusive end in the same units
  bbox?: string;             // JSON array [left, top, right, bottom]

  // Child keys are scoped to the parent item's library.
  noteKey?: string;
  attachmentKey?: string;    // PDF that supplied a physical page

  // Writes update the shared snapshot and, unless skipped, model coverage.
  wasTruncated?: boolean;    // Includes document and note truncation
  pagesIndexed?: number;     // Distinct page numbers after chunking, including estimates
  pagesTotal?: number;       // Total pages in the source PDF (0 if unknown)
}

/** Coverage and passage count for the active model. */
export interface ItemIndexStatus {
  libraryKey: string;
  itemKey: string;
  // Only the local-ID lookup adds itemId.
  itemId?: number;
  indexedAt: string;
  wasTruncated: boolean;
  pagesIndexed: number;
  pagesTotal: number;
  chunkCount: number;
}

/** Optional per-read signal for Zotero. A missing group falls outside the
 * scope. A library still loading or an unresolved identity leaves it incomplete. */
export interface ReadScope {
  complete: boolean;
}

export interface VectorStoreStats {
  /** Resolved identities in this index, including those awaiting reindexing. */
  totalPapers: number;
  /** Distinct resolved items with passages under at least one model. */
  indexedPapers: number;
  activeModel: string;
  coverage: { covered: number; total: number };
  totalChunks: number;
  avgChunksPerPaper: number;
  modelId: string;
  lastIndexed: Date | null;
  storageUsedBytes: number;

  // Counts across models include estimated pages.
  chunksWithLocation: number;      // Passages with a non-NULL page_number
  locationCoveragePercent: number; // Percentage of totalChunks with a page number
}
