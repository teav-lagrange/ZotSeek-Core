import { getIndexingMode, hasExcludeTag } from './index-settings';
import { waitForLibraryItems } from '../utils/library-items';
import { nativeLog } from '../utils/logger';
import type { IVectorStore } from './storage-factory';
import type { Source } from './index-rows-v34';
import { identityFromNotifierData } from './notifier-identity';
import { Logger } from '../utils/logger';
import { identityFromItem, libraryKeyFromLocalID, localItemIDFromIdentity } from './identity-resolver';
import { itemTitle } from '../utils/item-metadata';
import { readSummary } from './sources-v34';

declare const Zotero: any;

// Callback type for when items are ready to be indexed
type IndexCallback = (items: any[]) => Promise<void>;

/**
 * Whether child-note text is part of the index. Module-level (not a class
 * method) because SpiderMonkey does not reliably register methods added to a
 * class compiled into this project's esbuild IIFE bundle; see CLAUDE.md
 * pitfall #6.
 */
export function isNoteIndexingEnabled(): boolean {
  try {
    return Zotero.Prefs.get('zotseek.indexNotes', true) === true;
  } catch (e) {
    nativeLog.debug(`AutoIndexManager Error reading indexNotes pref: ${e}`);
    return false;
  }
}

export class AutoIndexManager {
  private static instance: AutoIndexManager | null = null;

  private logger: Logger;
  private notifierID: string | null = null;
  private running: boolean = false;

  // Queue of items waiting to be indexed
  private pendingItems: Set<number> = new Set();

  // Delay (seconds) for the currently scheduled batch timer, when the shortest-delay
  // rule has overridden the default. Cleared once the timer fires or is stopped.
  private pendingDelay: number | undefined;

  // Batch processing
  private batchTimer: any = null;
  // Callback to trigger indexing
  private invalidate?: (ids: number[]) => void;
  private indexCallback: IndexCallback | null = null;

  // Reference to vector store for checking if already indexed
  private vectorStore: IVectorStore | null = null;

  private constructor() {
    this.logger = new Logger('AutoIndexManager');
  }

  /**
   * Get singleton instance
   */
  public static getInstance(): AutoIndexManager {
    if (!AutoIndexManager.instance) {
      AutoIndexManager.instance = new AutoIndexManager();
    }
    return AutoIndexManager.instance;
  }

  /**
   * Set the callback to trigger indexing
   */
  public setIndexCallback(callback: IndexCallback, invalidate?: (ids: number[]) => void): void {
    this.invalidate = invalidate;
    this.indexCallback = callback;
  }

  /**
   * Set the vector store reference for checking indexed status
   */
  public setVectorStore(store: IVectorStore): void {
    this.vectorStore = store;
  }

  /**
   * Check if auto-indexing is enabled in preferences
   */
  private isEnabled(): boolean {
    try {
      const value = Zotero.Prefs.get('zotseek.autoIndex', true);
      return value === true;
    } catch (e) {
      this.logger.error(`Error reading autoIndex pref: ${e}`);
      return false;
    }
  }

  /**
   * Start monitoring for new items
   */
  public start(): void {
    if (this.running) {
      return;
    }

    // Invalidation remains active when automatic indexing is off.
    // Register Zotero notifier observer
    this.notifierID = Zotero.Notifier.registerObserver(
      {
        notify: async (
          event: string,
          type: string,
          ids: Array<string | number>,
          extraData: any
        ) => {
          await this.handleNotify(event, type, ids, extraData);
        }
      },
      ['item'],
      'zotseek-auto-index'
    );

    this.running = true;
    this.logger.info('Auto-index monitoring started');
  }

  /**
   * Stop monitoring
   */
  public stop(): void {
    if (!this.running) {
      return;
    }

    this.running = false;
    const notifierID = this.notifierID;
    this.notifierID = null;

    // Clear batch timer
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    this.pendingDelay = undefined;

    this.pendingItems.clear();

    if (notifierID) Zotero.Notifier.unregisterObserver(notifierID);
    this.logger.info('Auto-index monitoring stopped');
  }

  /**
   * Reload configuration (call when preferences change)
   */
  public reload(): void {
    if (!this.running) this.start();
    if (!this.isEnabled()) this.pendingItems.clear();
  }

  /** A notification invalidates affected configurations across all models.
   * Only a relevant event for the active request schedules an automatic read. */
  private async handleNotify(event: string, type: string, ids: Array<string | number>, extraData: any) {
    if (type !== 'item' || !['add', 'modify', 'trash', 'delete', 'refresh'].includes(event)) return;
    const seen = new Set<string>();
    const affected = async (parent: any, source: Source) => {
      if (!this.running || !parent || parent.deleted) return;
      const id = identityFromItem(parent);
      const key = parent.id + '/' + source;
      if (!id || seen.has(key)) return;
      seen.add(key);
      await this.vectorStore?.v34?.notify(id, source);
      this.invalidate?.([parent.id]);
      if (!this.running || !this.isEnabled() || !this.shouldProcess(parent)) return;
      if (source === 'note' && !isNoteIndexingEnabled()) return;
      if ((source === 'pdf' || source === 'html') && getIndexingMode(Zotero) !== 'full') return;
      this.pendingItems.add(parent.id);
      this.scheduleBatch(source === 'note' ? this.noteDelaySeconds() : undefined);
    };
    for (const raw of ids) {
      if (!this.running) return;
      try {
        const data = extraData?.[raw];
        if (event === 'delete') {
          // After an erase Zotero supplies the child's stable identity only.
          const id = identityFromNotifierData(data, libraryKeyFromLocalID);
          if (!id || !this.vectorStore?.deletedChildParents) continue;
          await waitForLibraryItems([data.libraryID]);
          const parents = await this.vectorStore.deletedChildParents(id.libraryKey, id.itemKey);
          for (const row of parents) {
            const local = localItemIDFromIdentity(row);
            if (local != null) await affected(Zotero.Items.get(local), row.source);
          }
          continue;
        }
        const item = await Zotero.Items.getAsync(Number(raw));
        if (!item || !this.running) continue;
        // A relink may send only an attachment refresh. Tree refreshes are not edits.
        if (event === 'refresh' && !item.isAttachment?.()) continue;
        let source: Source = 'summary';
        if (item.isNote?.()) source = 'note';
        else if (item.isAttachment?.()) {
          if (item.attachmentLinkMode != null &&
              item.attachmentLinkMode === Zotero.Attachments?.LINK_MODE_LINKED_URL) continue;
          if (item.isPDFAttachment?.()) source = 'pdf';
          else if (item.isSnapshotAttachment?.()) source = 'html';
          else continue;
        } else {
          if (item.deleted || item.parentID || item.isAnnotation?.() || event === 'trash') continue;
          const fields = data?.changed?.fields ?? data?.changed;
          // A type change can preserve the displayed title. Zotero can also
          // send a fieldless parent modify for a child outside the request.
          const typeEdit = fields && typeof fields === 'object' && ('itemType' in fields || 'itemTypeID' in fields);
          if (event === 'modify' && (!fields || !Object.keys(fields).length || typeEdit)) {
            const id = identityFromItem(item);
            if (id) {
              const { title, abstract } = readSummary(item);
              if (await this.vectorStore?.v34?.summaryMatches(id, title, abstract)) continue;
            }
          } else if (event === 'modify' && typeof fields === 'object' && !fields.primaryData?.deleted) {
            // Title is a base field. Case names, subjects and other mapped titles count too.
            const api = Zotero.ItemFields;
            const mapped = api?.getFieldIDFromTypeAndBase?.(item.itemTypeID, 'title');
            const title = mapped && api.getName?.(mapped);
            if (!['deleted', 'title', 'abstractNote', title].some(key => key && key in fields)) continue;
          }
        }
        await waitForLibraryItems([item.libraryID]);
        const oldParent = data?.changed?.parentKey;
        if (source !== 'summary' && typeof oldParent === 'string' && oldParent) {
          const oldId = Zotero.Items.getIDFromLibraryAndKey(item.libraryID, oldParent);
          if (oldId) await affected(Zotero.Items.get(oldId), source);
        }
        const parent = source === 'summary' ? item :
          item.parentID ? await Zotero.Items.getAsync(item.parentID) : null;
        await affected(parent, source);
      } catch (error) {
        this.logger.error('Could not resolve indexing notification: ' + error);
      }
    }
  }

  /**
   * Check if an item should be processed for auto-indexing
   */
  private shouldProcess(item: any): boolean {
    // Only process regular items (not notes, attachments, etc.)
    if (item.isNote() || item.isAttachment()) {
      return false;
    }

    // Must be top-level item
    if (item.parentID) {
      return false;
    }

    // Must have a title
    const title = itemTitle(item);
    if (!title || title.trim() === '') {
      return false;
    }

    // Exclude books if preference is set
    try {
      const excludeBooks = Zotero.Prefs.get('zotseek.excludeBooks', true);
      if (excludeBooks && item.itemType === 'book') {
        return false;
      }
    } catch {
      // Ignore preference errors
    }

    if (hasExcludeTag(item)) return false;

    // Respect index scope preference
    try {
      const indexScope = Zotero.Prefs.get('zotseek.indexScope', true);
      if (indexScope === 'user') {
        const userLibraryID = Zotero.Libraries.userLibraryID;
        if (item.libraryID !== userLibraryID) {
          return false;
        }
      }
    } catch {
      // Ignore preference errors
    }

    return true;
  }

  /**
   * Note-edit quiet period. Kept separate from autoIndexDelay because 10 seconds
   * of silence is normal for someone pausing mid-sentence while writing a note,
   * whereas autoIndexDelay was calibrated for PDF attachments arriving after an item.
   */
  private noteDelaySeconds(): number {
    const value = Zotero.Prefs.get('zotseek.noteIndexDelay', true);
    return typeof value === 'number' && value > 0 ? value : 60;
  }

  /**
   * Schedule batch processing (debounced)
   * Resets timer on each call so indexing only fires
   * after items stop arriving for the configured delay.
   */
  private scheduleBatch(delaySeconds?: number): void {
    const requested = delaySeconds
      ?? Math.max(1, Zotero.Prefs.get('zotseek.autoIndexDelay', true) ?? 10);

    // Shortest pending delay wins: a note still being typed must never hold
    // back a newly arrived PDF. The cost is one extra pass over that note,
    // which embedding reuse makes cheap.
    this.pendingDelay = this.batchTimer
      ? Math.min(this.pendingDelay ?? requested, requested)
      : requested;

    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
    }

    this.batchTimer = setTimeout(() => {
      this.pendingDelay = undefined;
      this.processBatch();
    }, this.pendingDelay * 1000);
  }

  /**
   * Process the queued batch of items
   */
  private async processBatch(): Promise<void> {
    this.batchTimer = null;

    if (this.pendingItems.size === 0 || !this.indexCallback) {
      return;
    }

    // Get all pending items
    const itemIds = Array.from(this.pendingItems);
    this.pendingItems.clear();

    try {
      // Get Zotero items
      const items = await Zotero.Items.getAsync(itemIds);
      // !item.deleted: an item trashed during the quiet period has already had
      // its embeddings deleted by the cleanup observer, and re-indexing it here
      // would write them straight back, leaving a trashed item searchable.
      const validItems = items.filter((item: any) =>
        item && !item.deleted && !item.isNote() && !item.isAttachment());

      if (this.running && this.isEnabled() && validItems.length > 0) {
        // The writer reports committed results when it finishes this work.
        await this.indexCallback(validItems);
      }
    } catch (error: any) {
      this.logger.error(`Auto-indexing failed: ${error?.message || error}`);
    }
  }

  /**
   * Get current queue status
   */
  public getStatus(): { running: boolean; pending: number; waiting: number } {
    return {
      running: this.running,
      pending: this.pendingItems.size,
      waiting: 0
    };
  }

}

// Export singleton getter
export const autoIndexManager = AutoIndexManager.getInstance();
