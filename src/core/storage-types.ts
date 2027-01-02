/** Records shared by the search, indexing and storage APIs. */
import type { TextSourceType } from './text-source-type';
import type { StableIdentity } from './identity-resolver';
import type { IndexProblem } from './index-rows-v34';

/** Retained child keys can recover the accessible parent of a deleted Zotero item. */
export interface DeletedChildParent extends StableIdentity {
  source: 'html' | 'pdf' | 'note';
}

/** Legacy v33 input records retained for regression fixtures. */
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
  // v34 reads the exact configuration. Empty strings mean no previous success.
  indexedAt: string;
  contentHash: string;

  pageNumber?: number;       // One-based, possibly estimated without a PDF key
  paragraphIndex?: number;   // Zero-based within the page or fallback text
  startChar?: number;        // Approximate UTF-16 offset in fallback text, inclusive
  endChar?: number;          // Exclusive end in the same units
  bbox?: string;             // JSON array [left, top, right, bottom]

  // Child keys are scoped to the parent item's library.
  noteKey?: string;
  attachmentKey?: string;    // HTML capture or PDF, within the parent library

  // v34 keeps truncation per configuration. Only legacy v33 carries page totals.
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
  pagesIndexed: number;  // Legacy page counters are zero on v34.
  pagesTotal: number;
  chunkCount: number;
}

/** Optional per-read signal for Zotero. A missing group falls outside the
 * scope. A library still loading or an unresolved identity leaves it incomplete. */
export interface ReadScope {
  complete: boolean;
}

export interface RequestRead extends ReadScope {
  /** Fetch the stored summary and extension evidence only for visible rows. */
  forColumn?: boolean;
}

/** Facts about one resolved parent for one exact request in Zotero. */
export interface RequestStatus extends StableIdentity {
  tracked: boolean;
  searchable: boolean;
  covered: boolean;
  needsRetry: boolean;
  needsUpdate: boolean;
  wasTruncated: boolean;
  indexedAt: string | null;
  column?: {
    problem?: IndexProblem;
    title: string;
    abstract: string | null;
    /** A last successful request is only a comparison point for an extension. */
    previous?: {
      mode: 'abstract' | 'full';
      includeChildNotes: boolean;
      wasTruncated: boolean;
      current: boolean;
    };
  };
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

  // v34 counts verified physical pages across models.
  chunksWithLocation: number;      // Passages with a non-NULL page_number
  locationCoveragePercent: number; // Percentage of totalChunks with a page number
}
