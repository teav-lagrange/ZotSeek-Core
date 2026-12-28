/**
 * ZotSeek index-status column for the Zotero item tree.
 *
 * Shows per-item indexing state so users can see at a glance which papers
 * are fully indexed, partially indexed (chunk limit hit), out of date, or
 * not indexed at all. Resolves issue #30 — silent truncation of long PDFs.
 *
 * Design:
 * - Registers ONE column via Zotero.ItemTreeManager.
 * - Status is computed from an in-memory cache keyed by item_id, hydrated
 *   in batches when getCellText() is called for unknown ids.
 * - Cache is invalidated whenever indexing writes happen (see invalidate()).
 * - "Outdated" detection is cheap: compares item.dateModified to indexed_at.
 */

import { Logger } from '../utils/logger';
import { IVectorStore, ItemIndexStatus } from '../core/storage-factory';
import { identityFromItem, StableIdentity } from '../core/identity-resolver';
import { itemsViewsOf } from './per-window-ui';

declare const Zotero: any;

export type IndexState =
  | 'not-indexed'
  | 'indexed'
  | 'partial'   // wasTruncated === true
  | 'outdated'  // item.dateModified > indexed_at
  | 'excluded'; // tag-based exclusion

interface CacheEntry {
  state: IndexState;
  // Raw status fields used to build the tooltip
  status: ItemIndexStatus | null;
  // Local timestamp for cache eviction
  cachedAt: number;
}

const CACHE_TTL_MS = 60 * 1000;        // Status cache stays warm for 1 minute
const BATCH_HYDRATE_SIZE = 200;        // Max ids to hit the DB with at once
const COLUMN_DATA_KEY = 'zotseek-index-status';
const EXCLUDE_TAG = 'zotseek:exclude'; // Must match hasExcludeTag() in index.ts

// Single-character status glyphs — kept ASCII-only so the column stays
// readable in all themes and is safe across Zotero versions.
const GLYPHS: Record<IndexState, string> = {
  'not-indexed': '',
  'indexed': '✓',
  'partial': '◐',
  'outdated': '↻',
  'excluded': '⊘',
};

export class ItemTreeIndexColumn {
  private logger = new Logger('IndexColumn');
  private cache = new Map<number, CacheEntry>();
  private pending = new Map<number, Promise<void>>();
  private registeredKey: string | null = null;
  private vectorStore: IVectorStore | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Register the column with Zotero's ItemTreeManager.
   * Safe to call multiple times — only registers once.
   */
  async register(vectorStore: IVectorStore): Promise<void> {
    if (this.registeredKey) return;

    this.vectorStore = vectorStore;

    try {
      const key = Zotero.ItemTreeManager.registerColumn({
        dataKey: COLUMN_DATA_KEY,
        label: 'ZotSeek',
        pluginID: 'zotseek@zotero.org',
        dataProvider: (item: any, _dataKey: string) => this.getCellText(item),
        zoteroPersist: ['width', 'hidden', 'sortDirection'],
        // Zotero expects a string width.
        width: '40',
        staticWidth: true,
        // Show the column in the main library view by default. Users can hide
        // it through the column-header context menu if they want; persistence
        // is handled by `zoteroPersist`.
        enabledTreeIDs: ['main'],
      });

      // Zotero returns the namespaced key used by both settings and unregistration.
      if (!key) {
        this.logger.warn('Index status column could not be registered');
        return;
      }
      this.registeredKey = key;
      const pane = Zotero.getMainWindow()?.ZoteroPane;
      await this.onViewReady(pane, pane?.itemsView);
      this.logger.info(`Registered item-tree column "${COLUMN_DATA_KEY}"`);
    } catch (e: any) {
      this.logger.error(`Failed to register column: ${e?.message || e}`);
    }
  }

  /**
   * Unregister on plugin shutdown.
   */
  async unregister(): Promise<void> {
    if (!this.registeredKey) return;
    try {
      Zotero.ItemTreeManager.unregisterColumn(this.registeredKey);
    } catch (e: any) {
      this.logger.warn(`Failed to unregister column: ${e?.message || e}`);
    }
    this.registeredKey = null;
    this.cache.clear();
    this.pending.clear();
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /** Supply a first-run default without overriding a saved choice or touching the private tree. */
  async onViewReady(pane: any, itemsView: any): Promise<void> {
    const key = this.registeredKey;
    const pref = 'zotseek.indexStatusColumn.firstShown';
    if (!key || !itemsView?.prefsId || Zotero.Prefs.get(pref, true)) return;
    try {
      const id = itemsView.prefsId;
      const settings = pane.getItemTreeColumnPrefs(id);
      if (!settings) return; // Library view initialization is still in progress.
      if (settings[key]?.hidden === undefined) {
        pane.setItemTreeColumnPrefs(id, {
          ...settings,
          [key]: { ...settings[key], hidden: false },
        });
        await itemsView.reloadColumnPrefs();
      }
      Zotero.Prefs.set(pref, true, true);
    } catch (error) {
      this.logger.warn('Could not initialize column visibility', error);
    }
  }

  /**
   * Drop cached status entries — call after any indexing operation.
   * The next paint will re-hydrate from the DB.
   */
  invalidate(itemIds?: number[]): void {
    if (!itemIds) {
      this.cache.clear();
      // Force the tree to repaint
      this.refreshTree();
      return;
    }
    for (const id of itemIds) this.cache.delete(id);
    this.refreshTree();
  }

  /**
   * Called synchronously by Zotero for every visible row.
   * Must return a string immediately — async hydration happens in the
   * background and the tree is refreshed when results arrive.
   */
  private getCellText(item: any): string {
    if (!item || !item.id) return '';

    // Regular items only — skip notes, attachments, annotations.
    // These types don't get indexed, so an empty cell is the honest answer.
    if (typeof item.isRegularItem === 'function' && !item.isRegularItem()) {
      return '';
    }

    const cached = this.cache.get(item.id);
    if (cached && (Date.now() - cached.cachedAt) < CACHE_TTL_MS) {
      return this.renderState(cached.state, item, cached.status);
    }

    // Not in cache — schedule a background hydration but return something now
    this.scheduleHydration(item.id);
    return cached ? this.renderState(cached.state, item, cached.status) : '';
  }

  /**
   * Background batch loader. Coalesces ids that arrive during the same
   * tick into a single DB query.
   */
  private scheduleHydration(itemId: number): void {
    if (this.pending.has(itemId)) return;

    // Mark this id as pending immediately so duplicate requests don't queue
    const placeholder = new Promise<void>((resolve) => {
      // Microtask defer — batches up everything Zotero asks for in this paint
      Promise.resolve().then(async () => {
        let hydrated = false;
        try {
          // Drain all ids that ended up pending during the same microtask
          const ids = Array.from(this.pending.keys()).slice(0, BATCH_HYDRATE_SIZE);
          if (ids.length > 0) {
            await this.hydrateBatch(ids);
            hydrated = true;
          }
        } finally {
          for (const id of this.pending.keys()) this.pending.delete(id);
          resolve();
          if (hydrated) this.refreshTree();
        }
      });
    });
    this.pending.set(itemId, placeholder);
  }

  private async hydrateBatch(ids: number[]): Promise<void> {
    if (!this.vectorStore || ids.length === 0) return;
    try {
      // Resolve items and their stable identities up front. We do the
      // identity resolution here (rather than letting the legacy id-keyed
      // shim do it inside the store) so we only walk Zotero.Items.get()
      // once per batch — meaningful on libraries with thousands of items.
      const items = ids
        .map((id) => Zotero.Items.get(id))
        .filter((it: any) => !!it);

      const identities: StableIdentity[] = items
        .map((it: any) => identityFromItem(it))
        .filter((i: StableIdentity | null): i is StableIdentity => i !== null);

      const byIdentity = identities.length > 0
        ? await this.vectorStore.getIndexStatusByIdentity(identities)
        : new Map<string, ItemIndexStatus>();

      const now = Date.now();
      // Build a per-item-id view that downstream cache lookups expect.
      const seen = new Set<number>();
      for (const item of items) {
        const identity = identityFromItem(item);
        const status = identity
          ? (byIdentity.get(`${identity.libraryKey}|${identity.itemKey}`) || null)
          : null;
        const cacheStatus = status ? { ...status, itemId: item.id } : null;
        this.cache.set(item.id, {
          status: cacheStatus,
          state: cacheStatus ? (cacheStatus.wasTruncated ? 'partial' : 'indexed') : 'not-indexed',
          cachedAt: now,
        });
        seen.add(item.id);
      }
      // Any ids we couldn't resolve (deleted/feed/etc.) still need to be
      // marked so we don't re-hydrate them every paint.
      for (const id of ids) {
        if (seen.has(id)) continue;
        this.cache.set(id, { status: null, state: 'not-indexed', cachedAt: now });
      }
    } catch (e: any) {
      this.logger.error(`hydrateBatch failed: ${e?.message || e}`);
    }
  }

  /**
   * Resolve the displayed glyph for an item, refining the cached state
   * with item-side info (exclusion tag, dateModified vs indexed_at).
   */
  private renderState(baseState: IndexState, item: any, status: ItemIndexStatus | null): string {
    // Exclusion overrides everything — the user explicitly opted this item out
    if (hasZotseekExcludeTag(item)) return GLYPHS['excluded'];

    if (baseState === 'not-indexed') return GLYPHS['not-indexed'];

    // Outdated detection — cheap string comparison on ISO timestamps
    if (status && status.indexedAt) {
      const dateModified: string | undefined = item.dateModified;
      if (dateModified && dateModified > status.indexedAt) {
        return GLYPHS['outdated'];
      }
    }

    return GLYPHS[baseState];
  }

  /**
   * Ask Zotero to repaint the item tree(s) so newly hydrated rows show
   * the right value.  Debounced to avoid scroll-jumping when many calls
   * arrive in quick succession (hydration batches, indexing checkpoints).
   *
   * Uses tree.invalidate() instead of refreshAndMaintainSelection() so
   * scroll position is preserved — fixes #34.
   *
   * Repaints every items view in every main window, since Zotero 11 can show
   * the column in several windows and library tabs at once (#70).
   */
  private refreshTree(): void {
    if (!this.registeredKey || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      for (const win of Zotero.getMainWindows?.() || []) {
        for (const itemsView of itemsViewsOf(win)) {
          try {
            const tree = itemsView.tree;
            if (tree && typeof tree.invalidate === 'function') {
              itemsView.invalidateRowCache(true);
              tree.invalidate();
            }
          } catch {
            // Non-critical — the next user interaction will repaint anyway.
          }
        }
      }
    }, 500);
  }
}

/**
 * Module-level helper (matches the pattern documented in CLAUDE.md
 * for utility functions inside the IIFE bundle).
 */
function hasZotseekExcludeTag(item: any): boolean {
  try {
    if (typeof item.getTags !== 'function') return false;
    const tags = item.getTags() as Array<{ tag: string }>;
    for (const t of tags) {
      if (t.tag === EXCLUDE_TAG) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export const itemTreeIndexColumn = new ItemTreeIndexColumn();
