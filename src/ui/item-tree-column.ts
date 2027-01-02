/** Synchronous item-tree rendering backed by batched v34 request reads. */
import { hasExcludeTag } from '../core/index-settings';
import { identityFromItem, type StableIdentity } from '../core/identity-resolver';
import { identity, type Scope } from '../core/index-rows-v34';
import { resolveItemAccess } from '../core/item-access';
import { hasRequestedChildren, summaryChanged } from '../core/sources-v34';
import { getScopeV34, type IVectorStore } from '../core/storage-factory';
import type { RequestStatus } from '../core/storage-types';
import { Logger } from '../utils/logger';
import { getString } from '../utils/locale';
import { indexStatusLabel, type IndexColumnState } from './index-status-label';
import { itemsViewsOf } from './per-window-ui';

declare const Zotero: any;

const CACHE_TTL_MS = 60 * 1000;
const BATCH_HYDRATE_SIZE = 200;
const COLUMN_DATA_KEY = 'zotseek-index-status';

// Zotero passes one string from the provider to the renderer. Keep the two
// warnings and the blank states distinct even when the tree recycles rows.
type CellValue = IndexColumnState | 'N6-searchable' | 'N7-searchable' |
  'N3-previous' | 'N4-previous' | 'N5-previous' | '';
interface CacheEntry {
  key: string;
  modified: string;
  value: string;
  cachedAt: number;
}

/** Matrix P04–P14. Exclusion is evaluated live before reading the cache. */
export function columnValue(row: RequestStatus, item: any, scope: Scope): CellValue {
  const { indexedAt, searchable, needsRetry, needsUpdate, wasTruncated, covered, column } = row;
  if (needsRetry) {
    if (indexedAt) return searchable ? 'N7-searchable' : 'N7';
    return searchable ? 'N2' : 'N1';
  }
  const update = searchable ? 'N6-searchable' : 'N6';
  if (needsUpdate) return update;
  if (indexedAt) {
    // Compare the same fields read by manual indexing, even after a restart.
    // The modification date alone says nothing about the inputs (#253).
    const changed = column && summaryChanged(item, column);
    if (changed) return update;
    if (changed === undefined || !covered) return 'UNKNOWN';
    if (!searchable) return wasTruncated ? 'UNKNOWN' : 'N5';
    return wasTruncated ? 'N4' : 'N3';
  }
  const prior = column?.previous;
  if (prior) {
    const added = hasRequestedChildren(item, {
      mode: scope.mode === 'full' && prior.mode === 'abstract' ? 'full' : 'abstract',
      includeChildNotes: scope.includeChildNotes && !prior.includeChildNotes,
    });
    if (added === undefined) return 'UNKNOWN';
    if (added) return update;
    // T99–T100. Only a pure extension with no additional sources can
    // display the earlier result. Never write or count a new success here.
    const reduced = (prior.mode === 'full' && scope.mode !== 'full') ||
      (prior.includeChildNotes && !scope.includeChildNotes);
    if (!reduced && prior.current && summaryChanged(item, column) === false) {
      if (!searchable) return prior.wasTruncated ? 'UNKNOWN' : 'N5-previous';
      return prior.wasTruncated ? 'N4-previous' : 'N3-previous';
    }
  }
  // Shared text alone cannot establish coverage for this configuration.
  return searchable || wasTruncated ? 'UNKNOWN' : 'N0';
}

function cellData(row: RequestStatus, item: any, scope: Scope) {
  const value = columnValue(row, item, scope);
  const problem = row.column?.problem;
  if (!row.needsRetry || !problem) return value;
  const source = getString('indexing-source-' + problem.sourceType);
  return value + '\n' + source + ' — ' + getString('repair-detail-' + problem.reason);
}

function renderCell(_index: number, data: string, column: { className: string }, _first: boolean, doc: Document) {
  const cell = doc.createElement('span');
  cell.className = `cell ${column.className}`;
  if (!data) return cell;
  const [value, problem] = data.split('\n');
  const [state, detail] = value.split('-') as [IndexColumnState, string?];
  const { glyph, label: text } = indexStatusLabel(state, detail === 'searchable' || state === 'N2');
  const extra = detail === 'previous' ? getString('column-previous') : problem;
  const label = extra ? text + ' ' + extra : text;
  cell.dataset.state = state;
  cell.setAttribute('role', 'img');
  cell.setAttribute('aria-label', label);
  cell.title = label;
  // Empty cells need a hover target too. Zotero removes the title from
  // untruncated text cells, so keep the glyph in its own unstyled span.
  cell.style.cssText = 'align-self: stretch; display: flex; align-items: center';
  const symbol = doc.createElement('span');
  symbol.textContent = glyph;
  cell.append(symbol);
  return cell;
}

export class ItemTreeIndexColumn {
  private logger = new Logger('IndexColumn');
  private cache = new Map<number, CacheEntry>();
  private pending = new Set<number>();
  private revision = 0;
  private observers: symbol[] = [];
  private stopWatching?: () => void;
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
        dataProvider: (item: any) => this.getCellData(item),
        renderCell,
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
      this.stopWatching = vectorStore.v34?.watchStatusEvidence?.(() => this.invalidate());
      for (const pref of ['embeddingModel', 'serverModels', 'indexingMode', 'indexNotes', 'excludeTag']) {
        const observer = Zotero.Prefs.registerObserver?.('zotseek.' + pref, () => this.invalidate(), true);
        if (observer != null) this.observers.push(observer);
      }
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
    for (const observer of this.observers.splice(0)) Zotero.Prefs.unregisterObserver(observer);
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.vectorStore = null;
    this.registeredKey = null;
    this.cache.clear();
    this.pending.clear();
    this.revision++;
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
      if (this.registeredKey === key) Zotero.Prefs.set(pref, true, true);
    } catch (error) {
      this.logger.warn('Could not initialize column visibility', error);
    }
  }

  /**
   * Drop cached status entries — call after any indexing operation.
   * The next paint will re-hydrate from the DB.
   */
  invalidate(itemIds?: number[]): void {
    this.revision++;
    if (!itemIds) {
      this.cache.clear();
      this.pending.clear();
      // Force the tree to repaint
      this.refreshTree();
      return;
    }
    for (const id of itemIds) this.cache.delete(id);
    this.refreshTree();
  }

  private getCellData(item: any): string {
    if (!item?.id || item.deleted || !item.isRegularItem?.()) return '';
    const id = identityFromItem(item);
    if (!id) return '';
    const access = resolveItemAccess(id);
    if (access.state !== 'ready' || access.itemId !== item.id) {
      this.cache.delete(item.id);
      return access.state === 'wait' ? 'loading' : '';
    }
    if (hasExcludeTag(item)) {
      // Removing the tag must reveal the latest state, including new incidents.
      this.cache.delete(item.id);
      return 'N8';
    }
    const cached = this.cache.get(item.id);
    const same = cached?.key === identity(id);
    if (same && cached.modified === item.dateModified && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      return cached.value;
    }
    this.scheduleHydration(item.id);
    return same ? cached.value : 'loading';
  }

  private scheduleHydration(itemId: number): void {
    const scheduled = this.pending.size > 0;
    this.pending.add(itemId);
    if (scheduled) return;
    void Promise.resolve().then(async () => {
      if (!this.pending.size || !this.registeredKey) return;
      const ids = [...this.pending];
      this.pending.clear();
      const revision = this.revision;
      try {
        const scope = getScopeV34();
        for (let start = 0; start < ids.length && revision === this.revision; start += BATCH_HYDRATE_SIZE) {
          await this.hydrateBatch(ids.slice(start, start + BATCH_HYDRATE_SIZE), scope, revision);
        }
        this.refreshTree();
      } catch (error) {
        this.logger.error('Could not load the index column', error);
      }
    });
  }

  private async hydrateBatch(ids: number[], scope: Scope, revision: number): Promise<void> {
    const store = this.vectorStore;
    if (!store?.getRequestStatus) return;
    const batch = new Map<number, StableIdentity>();
    try {
      for (const id of ids) {
        const key = identityFromItem(Zotero.Items.get(id));
        if (key) batch.set(id, key);
      }
      const rows = await store.getRequestStatus(scope, [...batch.values()], { complete: true, forColumn: true });
      // A write or preference change can finish while this batch is in flight.
      if (revision !== this.revision) return;
      const byIdentity = new Map(rows.map(row => [identity(row), row]));
      const cachedAt = Date.now();
      for (const [id, stable] of batch) {
        const item = Zotero.Items.get(id);
        const key = identity(stable);
        const row = byIdentity.get(key);
        if (!row || !item) {
          // Access changed during this read. Recheck when the item returns.
          this.cache.delete(id);
          continue;
        }
        this.cache.set(id, { key, modified: item.dateModified, value: cellData(row, item, scope), cachedAt });
      }
    } catch (error) {
      // Do not turn a failed read into a success or a self-sustaining repaint.
      if (revision !== this.revision) return;
      this.logger.error('Could not read the index column', error);
      for (const [id, stable] of batch) {
        this.cache.set(id, { key: identity(stable), modified: Zotero.Items.get(id)?.dateModified,
          value: 'UNKNOWN', cachedAt: Date.now() });
      }
    }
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

export const itemTreeIndexColumn = new ItemTreeIndexColumn();
