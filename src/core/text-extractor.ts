import { nativeLog } from '../utils/logger';
/**
 * Text Extractor - Extract text from Zotero items for embedding
 * 
 * Abstract mode reads title and abstract. Full Document mode also reads
 * document passages. Both modes can append child notes when enabled.
 */

import { Logger } from '../utils/logger';
import { registeredPdfId, ZoteroAPI, ZoteroItem } from '../utils/zotero-api';
import {
  Chunk,
  ChunkOptions,
  IndexingMode,
  chunkDocumentEx,
  chunkDocumentWithPagesEx,
  NoteSource,
  chunkNotesEx,
  getChunkOptionsFromPrefs,
  getIndexingMode
} from '../utils/chunker';
import { noteHtmlToText } from '../utils/note-text';
import { itemTitle } from '../utils/item-metadata';
import { identityFromItem } from './identity-resolver';
import type { IndexedInput } from './storage-types';
import type { TextSourceType } from './text-source-type';

declare const Zotero: any;

export type StoredNotes = Pick<IndexedInput, 'notes' | 'wasTruncated'>;

interface ExtractionOptions extends ChunkOptions {
  /** Replacing existing passages requires distinguishing a read error from a deletion. */
  requireCompleteNotes?: boolean;
  /** Active-model passages to keep without reading child text when notes are off. */
  storedNotes?: StoredNotes;
}

/** A child may have been deleted, moved, or replaced by another note. Only
 * a complete list of live keys can establish that a stored note is gone.
 * Never call getNote() here, even for an existing key whose text changed. */
async function retainStoredNotes(item: ZoteroItem, stored: StoredNotes) {
  if (!stored.notes.length) return null;
  const ids = item.getNotes?.();
  if (!Array.isArray(ids)) throw new Error('Cannot list child notes');
  const live = new Set<string>();
  for (const id of ids) {
    const note = await Zotero.Items.getAsync(id);
    if (!note || !note.key) throw new Error(`Cannot resolve child note ${id}`);
    if (!note.deleted) live.add(note.key);
  }
  if (!live.size) return null;
  // A pre-v10 note without a key cannot safely be matched to a live child.
  if (stored.notes.some(c => !c.noteKey)) throw new Error('Cannot identify a stored note while note indexing is off');
  const chunks = stored.notes.filter(c => live.has(c.noteKey!))
    .map((c, index) => ({ ...c, index, type: 'note' as const }));
  return { chunks, wasTruncated: chunks.length > 0 && stored.wasTruncated };
}

/**
 * Read every child note of an item, convert HTML to plain text, and chunk
 * each note on its own, so no chunk ever mixes two notes and every chunk
 * records which note it came from. Module-level (not a class method) because
 * SpiderMonkey does not reliably register all class methods added to a
 * class compiled into this project's esbuild IIFE bundle: a method added
 * here can be missing from the runtime prototype even though it is present
 * in the build output, so utility functions that do not need `this` are
 * kept as plain module-level functions instead.
 */
export async function collectNoteChunks(
  item: ZoteroItem,
  title: string,
  options: ExtractionOptions
): Promise<ReturnType<typeof chunkNotesEx> | null> {
  if (options.includeNotes === false) return null;
  if (!Zotero.Prefs.get('zotseek.indexNotes', true)) {
    if (options.storedNotes) return retainStoredNotes(item, options.storedNotes);
    // The preference changed after selection. Do not write an empty note set.
    if (options.requireCompleteNotes) throw new Error('Stored notes unavailable after preference change');
    return null;
  }

  const noteIds = item.getNotes?.();
  if (!Array.isArray(noteIds)) {
    if (options.requireCompleteNotes) throw new Error('Cannot list child notes');
    return null;
  }
  if (noteIds.length === 0) return null;

  const parts: NoteSource[] = [];
  for (const noteId of noteIds) {
    // On the first pass we can still save the paper and readable siblings.
    // On replacement, defer the item instead of deleting a stored passage.
    try {
      const note = await Zotero.Items.getAsync(noteId);
      if (!note) throw new Error(`Cannot resolve child note ${noteId}`);
      if (note.deleted) continue;
      if (!Zotero.Prefs.get('zotseek.indexNotes', true)) throw new Error('Note indexing disabled during extraction');
      const text = noteHtmlToText(note.getNote() || '');
      if (text) parts.push({ key: note.key, text });
    } catch (error: any) {
      if (options.requireCompleteNotes) throw error;
      nativeLog.debug(
        `TextExtractor Skipping note ${noteId} on item ${item.id}: ` +
        `${error?.message || error?.toString() || 'Unknown error'}`
      );
    }
  }
  if (parts.length === 0) return null;

  return chunkNotesEx(title, parts, options);
}

/**
 * Name an item well enough for a user to find it in their library.
 *
 * `item.id` alone is a local database id: it means nothing in the Zotero UI,
 * differs between machines, and was exactly what issue #54 could not act on.
 * Title and stable identity are both added when they can be read.
 *
 * Never throws. It is called from error handlers, where the item itself may
 * be the thing that is broken, and a throw there would escape the catch.
 * Module-level rather than a class method for the reason documented above
 * collectNoteChunks: SpiderMonkey does not reliably register every class
 * method compiled into this project's esbuild IIFE bundle.
 */
export function describeItem(item: any): string {
  const parts = [`item ${item?.id ?? '?'}`];

  try {
    const title = itemTitle(item);
    if (title) parts.push(`"${title}"`);
  } catch {
    /* unreadable title: the id and identity still say which item it is */
  }

  try {
    const identity = identityFromItem(item);
    if (identity) parts.push(`(${identity.libraryKey}/${identity.itemKey})`);
  } catch {
    /* unresolvable library: fall back to the local id alone */
  }

  return parts.join(' ');
}

export interface ExtractedText {
  itemId: number;
  itemKey: string;
  libraryId: number;
  title: string;
  text: string;
  source: TextSourceType;
  contentHash: string;
}

/**
 * Generate a hash for content to detect changes
 */
export function hashContent(content: string): string {
  // Use a simple hash for change detection
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return hash.toString(16);
}

// A replacement PDF can have exactly the same text on different pages.
// Include its location in change detection, keeping text-only hashes stable.
export function hashPassages(
  chunks: { text: string; attachmentKey?: string; pageNumber?: number }[],
  notesTruncated = false,
): string {
  const parts = chunks.map(c => c.attachmentKey
    ? c.text + '\u0000pdf:' + c.attachmentKey + ':' + c.pageNumber
    : c.text);
  return hashContent(parts.join('\n\n') + (notesTruncated ? '\u0000notes-truncated' : ''));
}

export interface ExtractedChunks {
  itemId: number;
  itemKey: string;
  libraryId: number;
  title: string;
  abstract: string | null;
  chunks: Chunk[];
  contentHash: string;
  /** Existing body kept in SQLite while replacing only metadata and notes. */
  preservedDocument?: 'partial' | 'complete';
  snapshotUnavailable?: boolean;
  failedPages?: number[];
  unavailablePdfKey?: string;
  /** The old source was detached and its replacement has no physical pages yet. */
  pendingReplacement?: boolean;
  /** A first pass may save readable passages without completing coverage. */
  incompletePdf?: boolean;
  /** A successful read of every page found no text. */
  blankPdf?: boolean;

  // Indexing status — populated from the chunker so callers can detect
  // when the maxChunksPerPaper limit cut off content from a long paper.
  notesTruncated?: boolean;
  wasTruncated: boolean;
  pagesIndexed: number;
  pagesTotal: number;
}

/** Cache offsets are estimates. A short cache that produced only a
 * summary cannot establish full coverage for an unreadable PDF. */
async function cachedDocument(
  api: ZoteroAPI, id: number, title: string, abstract: string | null, options: ChunkOptions,
  previousKey: string | undefined, blankPdf: boolean,
) {
  const cached = await api.getFullText(id);
  const totalPages = cached?.singlePdfId ? await api.getPageCount(cached.singlePdfId) : undefined;
  const result = chunkDocumentEx(title, abstract, cached?.text ?? null, 'full', { ...options, totalPages });
  // A registered source already returned above. If it was removed, its
  // stale links must go even if the replacement is still unavailable.
  const pendingReplacement = !!previousKey && !!cached?.hasPdf;
  // A readable web snapshot may contribute the entire cached body.
  const incompletePdf = !!cached?.hasPdf && !blankPdf && !pendingReplacement &&
    (!cached.hasPdfText || result.chunks.every(c => c.type === 'summary'));
  return { ...result, pendingReplacement, incompletePdf, snapshotUnavailable: !!cached?.snapshotUnavailable };
}

export interface ExtractionProgress {
  current: number;
  total: number;
  currentTitle: string;
  status: 'extracting' | 'done' | 'error';
  skipped: number;
}

export type ExtractionProgressCallback = (progress: ExtractionProgress) => void;

export class TextExtractor {
  private zoteroAPI: ZoteroAPI;
  private logger: Logger;

  constructor() {
    this.zoteroAPI = new ZoteroAPI();
    this.logger = new Logger('TextExtractor');
  }

  /**
   * Extract text from a single item (legacy method for backward compatibility)
   */
  async extractFromItem(item: ZoteroItem): Promise<ExtractedText | null> {
    try {
      const title = itemTitle(item) || 'Untitled';
      
      // Extract text using preferred sources
      const { text, source } = await this.zoteroAPI.extractText(item);
      
      if (!text || text.length < 10) {
        this.logger.warn(`Insufficient text for item ${item.id}`);
        return null;
      }

      // Generate content hash for change detection
      const contentHash = hashContent(text);

      return {
        itemId: item.id,
        itemKey: item.key,
        libraryId: item.libraryID,
        title,
        text,
        source,
        contentHash,
      };
    } catch (error) {
      this.logger.error(`Failed to extract text from item ${item.id}:`, error);
      return null;
    }
  }

  /**
   * Extract chunks from a single item based on indexing mode
   * Uses page-by-page extraction for accurate page numbers in 'full' mode
   */
  async extractChunksFromItem(
    item: ZoteroItem,
    mode?: IndexingMode,
    options?: ExtractionOptions,
    onError?: (message: string) => void,
    pdfKey?: string,
  ): Promise<ExtractedChunks | null> {
    try {
      const displayTitle = itemTitle(item);
      const title = displayTitle || 'Untitled';
      const abstract = item.getField('abstractNote') || null;

      // Get indexing mode from preference if not specified
      const indexingMode = mode ?? getIndexingMode(Zotero);
      const chunkOptions = options ?? getChunkOptionsFromPrefs(Zotero);

      let chunks: Chunk[];
      let wasTruncated = false;
      let pagesIndexed = 0;
      let pagesTotal = 0;
      let failedPages: number[] | undefined;
      let snapshotUnavailable = false;
      let incompletePdf = false;
      let blankPdf = false;
      let pendingReplacement = false;

      if (indexingMode === 'full') {
        // Use page-by-page extraction for accurate page numbers
        const sourceId = pdfKey ? await registeredPdfId(item, pdfKey) : undefined;
        const source = await this.zoteroAPI.getFullTextByPage(item.id, sourceId);
        failedPages = source?.failedPages;
        if (sourceId != null && (!source?.pages.length || source.attachmentKey !== pdfKey)) {
          // A cached string cannot confirm the source or physical positions.
          // Return a failed read, never a summary or substitute to write.
          return {
            itemId: item.id, itemKey: item.key, libraryId: item.libraryID, title, abstract,
            unavailablePdfKey: pdfKey, failedPages, chunks: [], contentHash: '',
            wasTruncated: false, pagesIndexed: 0, pagesTotal: 0,
          };
        }
        if (source?.pages.length) {
          incompletePdf = !!failedPages?.length;
          const result = chunkDocumentWithPagesEx(title, abstract, source.pages, indexingMode, chunkOptions);
          chunks = result.chunks;
          for (const chunk of chunks) {
            if (chunk.pageNumber) chunk.attachmentKey = source.attachmentKey;
          }
          wasTruncated = result.wasTruncated;
          pagesIndexed = result.pagesIndexed;
          pagesTotal = source.totalPages;
        } else {
          blankPdf = !!source && !failedPages?.length;
          // Fallback to legacy chunker if page extraction fails
          this.logger.debug(`Falling back to legacy chunking for item ${item.id}`);
          ({ chunks, wasTruncated, pagesIndexed, pagesTotal, pendingReplacement, incompletePdf, snapshotUnavailable } =
            await cachedDocument(this.zoteroAPI, item.id, title, abstract, chunkOptions, pdfKey, blankPdf));
        }
      } else {
        // Abstract mode - no fulltext needed
        const result = chunkDocumentEx(title, abstract, null, indexingMode, chunkOptions);
        chunks = result.chunks;
        wasTruncated = result.wasTruncated;
        pagesIndexed = result.pagesIndexed;
        pagesTotal = result.pagesTotal;
      }

      const notes = await collectNoteChunks(item, title, chunkOptions);
      if (notes) {
        const base = chunks.length;
        chunks = chunks.concat(notes.chunks.map((c, i) => ({ ...c, index: base + i })));
        wasTruncated ||= notes.wasTruncated;
      }

      // Do not turn the display placeholder alone into a search result.
      if (incompletePdf && !displayTitle.trim()) {
        chunks = chunks.filter(c => c.type !== 'summary' || c.text !== title);
      }
      if (chunks.length === 0) {
        if (incompletePdf) onError?.('PDF unavailable and no usable passages');
        this.logger.warn(`No chunks generated for item ${item.id}`);
        return null;
      }

      // Log chunk distribution by page for debugging
      const pageDistribution = new Map<number, number>();
      for (const chunk of chunks) {
        const page = chunk.pageNumber || 0;
        pageDistribution.set(page, (pageDistribution.get(page) || 0) + 1);
      }
      const pageInfo = [...pageDistribution.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([page, count]) => `p${page}:${count}`)
        .join(' ');
      this.logger.debug(`Item ${item.id}: ${chunks.length} chunks across pages [${pageInfo}]`);

      // Generate content hash from all chunk texts
      // An empty digest schedules a full retry without another parent edit.
      const contentHash = pendingReplacement ? '' : hashPassages(chunks, notes?.wasTruncated);

      return {
        itemId: item.id,
        itemKey: item.key,
        libraryId: item.libraryID,
        title,
        abstract,
        chunks,
        contentHash,
        failedPages,
        incompletePdf,
        blankPdf,
        pendingReplacement,
        snapshotUnavailable,
        notesTruncated: notes?.wasTruncated,
        wasTruncated,
        pagesIndexed,
        pagesTotal,
      };
    } catch (error: any) {
      // Better error logging - Error objects don't serialize well
      const errorMessage = error?.message || error?.toString() || 'Unknown error';
      const errorStack = error?.stack || '';
      this.logger.error(`Failed to extract chunks from ${describeItem(item)}: ${errorMessage}`);
      // Returning null on its own is indistinguishable from an item that
      // simply has no text, which is ordinary. Tell the caller which it was.
      onError?.(errorMessage);
      if (errorStack) {
        // Use native diagnostics, never console: this runs in the plugin scope, which has
        // no console, and a ReferenceError thrown here would escape the very
        // catch that is meant to keep one bad item from ending the run (#54).
        nativeLog.debug(`TextExtractor Stack trace for ${describeItem(item)}: ${errorStack}`);
      }
      return null;
    }
  }

  /**
   * Extract text from multiple items with progress callback (legacy)
   */
  async extractFromItems(
    items: ZoteroItem[],
    onProgress?: ExtractionProgressCallback
  ): Promise<ExtractedText[]> {
    const results: ExtractedText[] = [];
    let skipped = 0;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const title = itemTitle(item) || 'Untitled';

      // Report progress
      if (onProgress) {
        onProgress({
          current: i + 1,
          total: items.length,
          currentTitle: title,
          status: 'extracting',
          skipped,
        });
      }

      const extracted = await this.extractFromItem(item);
      if (extracted) {
        results.push(extracted);
      } else {
        skipped++;
      }

      // Yield to UI thread periodically
      if (i % 10 === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }

    // Report completion
    if (onProgress) {
      onProgress({
        current: items.length,
        total: items.length,
        currentTitle: '',
        status: 'done',
        skipped,
      });
    }

    this.logger.info(`Extracted text from ${results.length}/${items.length} items (${skipped} skipped)`);

    return results;
  }

  /**
   * Extract chunks from multiple items with progress callback
   */
  async extractChunksFromItems(
    items: ZoteroItem[],
    mode?: IndexingMode,
    options?: ChunkOptions,
    onProgress?: ExtractionProgressCallback,
    sources?: ReadonlyMap<number, { pdfKey?: string; storedNotes?: StoredNotes }>,
  ): Promise<ExtractedChunks[]> {
    const results: ExtractedChunks[] = [];
    let skipped = 0;
    let totalChunks = 0;

    // Get mode and options once
    const indexingMode = mode ?? getIndexingMode(Zotero);
    const chunkOptions = options ?? getChunkOptionsFromPrefs(Zotero);
    
    this.logger.info(`Extracting chunks with mode: ${indexingMode}`);

    for (let i = 0; i < items.length; i++) {
      const item = items[i];

      // Reading the item can fail too, and a throw here used to end the whole
      // batch before extraction was even attempted. describeItem never throws.
      let title: string;
      try {
        title = itemTitle(item) || 'Untitled';
      } catch {
        title = describeItem(item);
      }

      // Deliberately outside the per-item guard below: callers cancel a run by
      // throwing from this callback, and that throw has to reach them.
      if (onProgress) {
        onProgress({
          current: i + 1,
          total: items.length,
          currentTitle: title,
          status: 'extracting',
          skipped,
        });
      }

      // One item that fails costs that item, not the run. The embedding stage
      // has worked this way since v1.10.0; extraction did not, and a single
      // unreadable item aborted a whole 5000-item library (#54).
      const failures: string[] = [];
      let extracted: ExtractedChunks | null = null;
      try {
        const source = sources?.get(item.id);
        const options = source ? { ...chunkOptions, requireCompleteNotes: true, storedNotes: source.storedNotes } : chunkOptions;
        extracted = await this.extractChunksFromItem(
          item, indexingMode, options, (message) => failures.push(message), source?.pdfKey,
        );
      } catch (error: any) {
        // extractChunksFromItem catches its own errors, so arriving here means
        // that net tore. Contain it rather than trusting it twice.
        const message = error?.message || error?.toString() || 'Unknown error';
        failures.push(message);
        this.logger.error(`Extraction threw for ${describeItem(item)}: ${message}`);
        if (error?.stack) nativeLog.debug(`TextExtractor ${error.stack}`);
      }

      if (extracted) {
        results.push(extracted);
        totalChunks += extracted.chunks.length;
      } else {
        skipped++;
      }

      if (failures.length > 0 && onProgress) {
        onProgress({
          current: i + 1,
          total: items.length,
          currentTitle: describeItem(item),
          status: 'error',
          skipped,
        });
      }

      // Yield to UI thread periodically
      if (i % 10 === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }

    // Report completion
    if (onProgress) {
      onProgress({
        current: items.length,
        total: items.length,
        currentTitle: '',
        status: 'done',
        skipped,
      });
    }

    this.logger.info(`Extracted ${totalChunks} chunks from ${results.length}/${items.length} items (${skipped} skipped)`);

    return results;
  }

  /**
   * Get regular items (not notes/attachments) from a collection
   */
  async getItemsFromCollection(collectionId: number): Promise<ZoteroItem[]> {
    return this.zoteroAPI.getCollectionItems(collectionId);
  }

  /**
   * Get regular items from a library
   */
  async getItemsFromLibrary(libraryId: number): Promise<ZoteroItem[]> {
    return this.zoteroAPI.getLibraryItems(libraryId);
  }
}

// Singleton instance
export const textExtractor = new TextExtractor();
