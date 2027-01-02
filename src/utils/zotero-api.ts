/**
 * Zotero API wrapper
 * Provides type-safe access to Zotero's internal APIs
 *
 * Reference: https://windingwind.github.io/doc-for-zotero-plugin-dev/main/item-operations.html
 */

import { DOCUMENT_TEXT_SOURCES } from '../core/index-integrity';
import type { TextSourceType } from '../core/text-source-type';
import { waitForLibraryItems } from './library-items';
import { itemDate, itemTitle } from './item-metadata';

declare const Zotero: any;

export interface ZoteroItem {
  id: number;
  key: string;
  libraryID: number;
  itemType: string;
  getField(field: string): string;
  setField(field: string, value: string): void;
  getCreators(): ZoteroCreator[];
  getCreatorJSON(index: number): { firstName: string; lastName: string; creatorType: string };
  getAttachments(): number[];  // Returns attachment IDs
  getNotes(): number[];        // Returns note IDs
  isRegularItem(): boolean;
  isAttachment(): boolean;
  isNote(): boolean;
  relatedItems: string[];      // Related item keys
  addRelatedItem(item: ZoteroItem): void;
  saveTx(): Promise<number>;
}

export interface ZoteroCreator {
  firstName: string;
  lastName: string;
  creatorType: string;
}

export interface ZoteroAttachment {
  attachmentLinkMode?: number;
  id: number;
  key: string;
  attachmentContentType: string;
  attachmentText: Promise<string>;  // Full text from PDF/HTML
  isPDFAttachment(): boolean;
  isSnapshotAttachment(): boolean;
  getFilePath(): Promise<string>;
}

interface PdfPageSource {
  attachmentKey: string;
  totalPages: number;
  pages: Array<{ pageNumber: number; text: string }>;
  failedPages: number[];
}

export interface ZoteroCollection {
  id: number;
  key: string;
  name: string;
  libraryID: number;
  getChildItems(includeDeleted?: boolean): ZoteroItem[];
}

import { Logger } from './logger';
const logger = new Logger('ZoteroAPI');

interface ResultLocation {
  itemKey: string;
  textSource?: TextSourceType;
  pageNumber?: number;
  attachmentKey?: string;
  annotationKey?: string;
  noteKey?: string;
}

type ResultTarget =
  | { kind: 'note'; id: number }
  | { kind: 'pdf'; id: number; attachmentKey: string; pageNumber: number }
  | { kind: 'annotation'; id: number; attachmentKey: string; pageNumber?: number; annotationKey: string };

/** Shared by the reader and both HTTP transports. Never guess a source from
 * the parent's preferred attachment or from a page estimate. */
export function resolveResultTarget(itemId: number, result: ResultLocation): ResultTarget | null {
  try {
    const parent = Zotero.Items.get(itemId);
    if (!parent || parent.deleted || parent.key !== result.itemKey) return null;
    const child = (key: string | undefined, parentId: number) => {
      if (!key || !/^[A-Z0-9]{8}$/.test(key)) return null;
      const item = Zotero.Items.getByLibraryAndKey(parent.libraryID, key);
      return item && !item.deleted && item.libraryID === parent.libraryID && item.parentID === parentId
        ? item : null;
    };
    if (result.textSource === 'note') {
      const note = child(result.noteKey, itemId);
      return note?.isNote() ? { kind: 'note', id: note.id } : null;
    }
    const attachment = child(result.attachmentKey, itemId);
    if (!attachment) return null;
    const { pageNumber } = result;
    if (result.textSource === 'annotation') {
      const annotation = child(result.annotationKey, attachment.id);
      if (!annotation?.isAnnotation()) return null;
      return { kind: 'annotation', id: attachment.id, attachmentKey: attachment.key,
        annotationKey: annotation.key, pageNumber };
    }
    if (!DOCUMENT_TEXT_SOURCES.has(result.textSource ?? '') || !attachment.isPDFAttachment() ||
        !pageNumber || !Number.isSafeInteger(pageNumber) || pageNumber < 1) return null;
    return { kind: 'pdf', id: attachment.id, attachmentKey: attachment.key, pageNumber };
  } catch (error) {
    logger.debug('Cannot resolve passage location', error);
    return null;
  }
}

/** A missing file still belongs to the paper. Only a change to the list
 * of children releases the verified source for a new selection. */
export async function registeredPdfId(item: ZoteroItem, key: string): Promise<number | undefined> {
  const ids = item.getAttachments();
  const id = Zotero.Items.getIDFromLibraryAndKey?.(item.libraryID, key);
  if (id && ids.includes(id)) return id;
  // A library lookup may not have loaded this child yet. Check membership
  // by key before concluding it has been removed.
  for (const childId of ids) {
    const child = Zotero.Items.get(childId) || await Zotero.Items.getAsync(childId);
    if (!child) throw new Error('Cannot resolve a registered attachment');
    if (!child.deleted && child.key === key) return childId;
  }
  return undefined;
}

/**
 * Wrapper for Zotero API access
 */
export class ZoteroAPI {
  /**
   * Get currently selected items in Zotero
   */
  getSelectedItems(): ZoteroItem[] {
    try {
      const pane = Zotero.getActiveZoteroPane();
      if (!pane) return [];
      return pane.getSelectedItems() || [];
    } catch (error) {
      logger.debug(`Failed to get selected items: ${error}`);
      return [];
    }
  }

  /**
   * Get all items in a collection using Search API
   * Reference: https://windingwind.github.io/doc-for-zotero-plugin-dev/main/search-operations.html
   */
  async getCollectionItems(collectionId: number, libraryId?: number): Promise<ZoteroItem[]> {
    try {
      const s = new Zotero.Search();
      s.libraryID = libraryId || Zotero.Libraries.userLibraryID;
      await waitForLibraryItems([s.libraryID]);
      s.addCondition('collectionID', 'is', collectionId);
      s.addCondition('recursive', 'true');  // Include subcollections
      s.addCondition('itemType', 'isNot', 'attachment');
      s.addCondition('itemType', 'isNot', 'note');

      // Exclude books if preference is set
      const excludeBooks = Zotero.Prefs.get('zotseek.excludeBooks', true) ?? true;
      if (excludeBooks) {
        s.addCondition('itemType', 'isNot', 'book');
      }

      const itemIDs = await s.search();
      return Zotero.Items.getAsync(itemIDs);
    } catch (error) {
      logger.debug(`Failed to get collection items: ${error}`);
      throw error;
    }
  }

  /**
   * Get all regular items in user's library using Search API
   */
  async getLibraryItems(libraryId?: number): Promise<ZoteroItem[]> {
    try {
      const s = new Zotero.Search();
      s.libraryID = libraryId || Zotero.Libraries.userLibraryID;
      await waitForLibraryItems([s.libraryID]);
      s.addCondition('itemType', 'isNot', 'attachment');
      s.addCondition('itemType', 'isNot', 'note');

      // Exclude books if preference is set
      const excludeBooks = Zotero.Prefs.get('zotseek.excludeBooks', true) ?? true;
      if (excludeBooks) {
        s.addCondition('itemType', 'isNot', 'book');
      }

      const itemIDs = await s.search();
      return Zotero.Items.getAsync(itemIDs);
    } catch (error) {
      logger.debug(`Failed to get library items: ${error}`);
      throw error;
    }
  }

  /**
   * Get all indexable libraries (user + groups, excluding feeds).
   */
  getAllLibraries(): Array<{ libraryID: number; name: string; libraryType: string; groupID?: number }> {
    try {
      const libs: any[] = Zotero.Libraries.getAll();
      return libs
        .filter((lib: any) => lib.libraryType === 'user' || lib.libraryType === 'group')
        .map((lib: any) => ({
          libraryID: lib.libraryID,
          name: lib.name,
          libraryType: lib.libraryType,
          groupID: lib.groupID,
        }));
    } catch (error) {
      logger.debug(`Failed to get all libraries: ${error}`);
      throw error;
    }
  }

  /**
   * Get all regular items across all indexable libraries (user + groups).
   */
  async getAllLibraryItems(): Promise<ZoteroItem[]> {
    const libraries = this.getAllLibraries();
    const allItems: ZoteroItem[] = [];
    for (const lib of libraries) {
      // Abort an incomplete scope before a rebuild can clear the index.
      const items = await this.getLibraryItems(lib.libraryID);
      logger.debug(`Got ${items.length} items from library ${lib.libraryID} (${lib.libraryType})`);
      allItems.push(...items);
    }
    return allItems;
  }

  /**
   * Get item by ID
   */
  getItem(itemId: number): ZoteroItem | null {
    try {
      return Zotero.Items.get(itemId);
    } catch (error) {
      logger.debug(`Failed to get item ${itemId}: ${error}`);
      return null;
    }
  }

  /**
   * Get items by IDs
   */
  async getItems(itemIds: number[]): Promise<ZoteroItem[]> {
    try {
      return Zotero.Items.getAsync(itemIds);
    } catch (error) {
      logger.debug(`Failed to get items: ${error}`);
      return [];
    }
  }

  private attachmentIds(itemId: number): number[] {
    // A failed lookup must not masquerade as an intentional removal.
    const item = this.getItem(itemId);
    if (!item) throw new Error('Cannot list attachments for item ' + itemId);
    return item.isRegularItem?.() ? item.getAttachments() : [];
  }

  /** Cached text can combine several files. Only a single PDF can supply
   * a page count for estimation. None of these offsets is a reader target. */
  async getFullText(itemId: number): Promise<{
    text: string; singlePdfId?: number; snapshotUnavailable: boolean; hasPdf: boolean; hasPdfText: boolean;
  } | null> {
    const parts: string[] = [];
    let singlePdfId: number | undefined;
    let snapshotUnavailable = false;
    let hasPdf = false;
    let hasPdfText = false;
    for (const id of this.attachmentIds(itemId)) {
      // Resolve the registered child before reading it. A lookup failure
      // must not be interpreted as a deliberate deletion.
      const attachment = (Zotero.Items.get(id) || await Zotero.Items.getAsync(id)) as ZoteroAttachment;
      if (!attachment) throw new Error('Attachment not loaded');
      const pdf = attachment.isPDFAttachment();
      if (!pdf && !attachment.isSnapshotAttachment()) continue;
      if (attachment.attachmentLinkMode != null &&
          attachment.attachmentLinkMode === Zotero.Attachments?.LINK_MODE_LINKED_URL) continue;
      if (pdf) hasPdf = true;
      try {
        const text = await attachment.attachmentText;
        if (!text?.trim()) {
          if (!pdf) snapshotUnavailable = true;
          continue;
        }
        if (pdf) hasPdfText = true;
        singlePdfId = !parts.length && pdf ? id : undefined;
        parts.push(text);
      } catch (error) {
        if (!pdf) snapshotUnavailable = true;
        logger.debug('Cannot read cached text for attachment ' + id, error);
      }
    }
    if (!parts.length && !snapshotUnavailable && !hasPdf) return null;
    return { text: parts.join('\n\n'), singlePdfId, snapshotUnavailable, hasPdf, hasPdfText };
  }

  async getPageCount(attachmentId: number): Promise<number | undefined> {
    try {
      const total = (await Zotero.Fulltext.getPages(attachmentId))?.total;
      return Number.isSafeInteger(total) && total > 0 ? total : undefined;
    } catch (error) {
      logger.debug('Cannot read page count for attachment ' + attachmentId, error);
      return undefined;
    }
  }

  /** Read just the specified PDF. A fresh PDF or a scan may have no page count
   * in Zotero's index. The first page read can supply the actual total. */
  async readPdfPages(attachment: ZoteroAttachment, count?: number): Promise<PdfPageSource | null> {
    const { id, key } = attachment;
    const pages: PdfPageSource['pages'] = [];
    const failedPages: number[] = [];
    let totalPages = count ?? 0;
    for (let index = 0; index === 0 || index < totalPages; index++) {
      try {
        const page = await Zotero.PDFWorker.getFullText(id, [index], false, null);
        if (Number.isSafeInteger(page?.totalPages) && page.totalPages > 0) {
          if (index === 0) totalPages = page.totalPages;
          else if (page.totalPages !== totalPages) throw new Error('PDF changed during extraction');
        }
        if (typeof page?.text !== 'string') failedPages.push(index + 1);
        else if (page.text.trim()) pages.push({ pageNumber: index + 1, text: page.text });
      } catch (error) {
        failedPages.push(index + 1);
        logger.debug('Cannot read PDF page ' + (index + 1), error);
      }
      if (index === 0 && !totalPages) totalPages = await this.getPageCount(id) ?? 0;
    }
    if (!totalPages && !pages.length) return null;
    return { attachmentKey: key, totalPages, pages, failedPages };
  }

  /** Select the first readable PDF only when no verified source remains. */
  async getFullTextByPage(itemId: number, sourceId?: number): Promise<PdfPageSource | null> {
    let failedSource: PdfPageSource | null = null;
    let blankSource: PdfPageSource | null = null;
    let unreadable = false;
    for (const id of sourceId == null ? this.attachmentIds(itemId) : [sourceId]) {
      try {
        const attachment = Zotero.Items.get(id) || await Zotero.Items.getAsync(id);
        if (!attachment || attachment.deleted || !attachment.isPDFAttachment()) continue;
        if (attachment.fileExists && !await attachment.fileExists()) {
          unreadable = true;
          continue;
        }
        const totalPages = await this.getPageCount(id);
        if (!totalPages) {
          unreadable = true;
          continue;
        }
        const result = await this.readPdfPages(attachment, totalPages);
        if (!result) continue;
        if (result.pages.length) return result;
        // All successful reads may be blank. Keep the error evidence even
        // when extraction falls back to the attachment cache.
        if (result.failedPages.length) failedSource ??= result;
        else blankSource ??= result;
      } catch (error) {
        unreadable = true;
        logger.debug('Cannot read PDF attachment ' + id, error);
      }
    }
    return failedSource ?? (unreadable ? null : blankSource);
  }

  /**
   * Extract text from item (title + abstract, with fulltext fallback)
   */
  async extractText(item: ZoteroItem): Promise<{ text: string; source: TextSourceType }> {
    const title = itemTitle(item);
    const abstract = item.getField('abstractNote') || '';

    // Prefer title + abstract
    if (abstract.length > 50) {
      return {
        text: `${title}\n\n${abstract}`,
        source: 'abstract'
      };
    }

    // Try full text from attachments
    const fullText = (await this.getFullText(item.id))?.text;
    if (fullText && fullText.length > 100) {
      // Use first 500 words of full text
      const words = fullText.split(/\s+/).slice(0, 500);
      return {
        text: `${title}\n\n${words.join(' ')}`,
        source: 'fulltext'
      };
    }

    // Fall back to title only
    return {
      text: title,
      source: 'title_only'
    };
  }

  /**
   * Set two items as related to each other
   */
  async setRelated(itemA: ZoteroItem, itemB: ZoteroItem): Promise<void> {
    itemA.addRelatedItem(itemB);
    await itemA.saveTx();
    itemB.addRelatedItem(itemA);
    await itemB.saveTx();
    logger.debug(`Set items ${itemA.id} and ${itemB.id} as related`);
  }

  /**
   * Format authors for display
   */
  formatAuthors(item: ZoteroItem): string {
    const creators = item.getCreators();
    const authors = creators.filter(c => c.creatorType === 'author');

    if (authors.length === 0) return '';
    if (authors.length === 1) return authors[0].lastName;
    if (authors.length === 2) return `${authors[0].lastName} & ${authors[1].lastName}`;
    return `${authors[0].lastName} et al.`;
  }

  /**
   * Get year from item
   */
  getYear(item: ZoteroItem): number | null {
    const date = itemDate(item);
    if (!date) return null;
    const year = parseInt(date.substring(0, 4), 10);
    return isNaN(year) ? null : year;
  }

  /**
   * Select an item in Zotero.
   *
   * Zotero's selectItem() is async and ends by switching to the library tab.
   * A caller that opens a reader next must await this first, or the switch
   * lands after the reader opens and leaves it behind the library.
   */
  async selectItem(itemId: number): Promise<void> {
    try {
      const pane = Zotero.getActiveZoteroPane();
      if (pane) {
        await pane.selectItem(itemId);
      }
    } catch (error) {
      logger.debug(`Failed to select item ${itemId}: ${error}`);
    }
  }

  /**
   * Select multiple items in Zotero. Async for the same reason as selectItem().
   */
  async selectItems(itemIds: number[]): Promise<void> {
    try {
      const pane = Zotero.getActiveZoteroPane();
      if (pane && itemIds.length > 0) {
        await pane.selectItems(itemIds);
      }
    } catch (error) {
      logger.debug(`Failed to select items: ${error}`);
    }
  }

  /** Select the library row first, then open only the verified passage. */
  async openResult(itemId: number, result: ResultLocation): Promise<void> {
    const target = resolveResultTarget(itemId, result);
    await this.selectItem(target?.kind === 'note' ? target.id : itemId);
    if (target && target.kind !== 'note') {
      const location = target.kind === 'annotation'
        ? { annotationID: target.annotationKey }
        : { pageIndex: target.pageNumber - 1 };
      await Zotero.Reader.open(target.id, location);
    }
  }

  /**
   * Get user library ID
   */
  getUserLibraryID(): number {
    return Zotero.Libraries.userLibraryID;
  }
}

