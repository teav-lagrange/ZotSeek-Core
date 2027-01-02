/**
 * ZotSeek - Semantic Search for Zotero
 *
 * Main entry point for the plugin.
 */

// Access Zotero through the global context set by bootstrap
declare const _globalThis: any;
declare const Zotero: any;
declare const Services: any;

// Import core modules
import { getVectorStore, IVectorStore } from './core/storage-factory';
import { embeddingPipeline } from './core/embedding-pipeline';
import { searchService } from './core/search-service';
import { indexingEngine, PENDING_INDEX_SCOPE } from './core/indexing-engine';
import { hasExcludeTag } from './core/index-settings';
import { runIndexRepair } from './core/index-repair';
import { ZoteroAPI } from './utils/zotero-api';
import { freezeRequest, describeRequest, ReductionDeclined, type FrozenRequest } from './core/indexing-v34';
import { getZotero } from './utils/zotero-helper';
import { itemTitle } from './utils/item-metadata';
import { autoIndexManager, isNoteIndexingEnabled } from './core/auto-index-manager';
import { getString } from './utils/locale';
import { StableProgressWindow, showQuickNotification } from './utils/stable-progress';
// UI components
import { searchDialogWithVTable } from './ui/search-dialog-with-vtable';
import { similarDocumentsWrapper } from './ui/similar-documents-wrapper';
import { toolbarButton } from './ui/toolbar-button';
import { registerMenus } from './ui/native-menus';
import { PerWindowUI } from './ui/per-window-ui';
import { itemTreeIndexColumn } from './ui/item-tree-column';
import { preferencesManager } from './ui/preferences';
import { resolveItemAccess } from './core/item-access';
import { identityFromItem } from './core/identity-resolver';
import { getActiveModelId } from './core/model-registry';
import {
  parseVersionMap, recordRepairOutcome, estimateRepairMinutes,
  decideRepairOffer, REPAIR_VERSION, repairDurationArgs,
} from './core/index-integrity';
import { PluginLifecycle, type PluginInfo } from './plugin-lifecycle';
import { getIndexStatistics, formatDuration, type IndexStatistics } from './core/index-statistics';
import { checkAndOfferResume, type BulkScope } from './core/indexing-resume';
import { runBulkIndex, runLibraryIndex } from './ui/bulk-index-controller';
import { runAutoIndex } from './ui/auto-index-controller';
import type { IndexingContext } from './ui/indexing-context';

import { collectCollectionItems } from './utils/collection-items';
import { collectNoteBackfillItems, NoteBackfillDeps } from './utils/note-backfill';
import { cleanupObserver } from './core/index-cleanup-observer';

import { Logger, nativeLog } from './utils/logger';

/**
 * Wire the notes-backfill selection to the live Zotero and the vector store.
 *
 * Module-level rather than a class method: it needs no `this`, and SpiderMonkey
 * does not reliably register methods added to the class compiled into this
 * esbuild IIFE bundle.
 */
function makeNoteBackfillDeps(store: IVectorStore): NoteBackfillDeps {
  return {
    hasExcludeTag,
    identityOf: (item: any) => identityFromItem(item),
    isIndexed: (libraryKey: string, itemKey: string) => store.isIndexedByIdentity(libraryKey, itemKey),
    getNote: (noteId: number) => Zotero.Items.getAsync(noteId),
    onError: (message: string) => nativeLog.debug(`${message}`),
  };
}

function invalidateItems(ids?: number[]): void {
  itemTreeIndexColumn.invalidate(ids);
}

const REPAIR_DONE_PREF = 'zotseek.v34.repair.done';
const REPAIR_OFFERED_PREF = 'zotseek.v34.repair.offered';

/** Record a finished repair for the model, so it is neither offered nor needed again. */
function recordRepairDone(modelId: string, completed: boolean): void {
  if (!completed) return;
  try {
    const done = parseVersionMap(Zotero.Prefs.get(REPAIR_DONE_PREF, true));
    Zotero.Prefs.set(REPAIR_DONE_PREF, JSON.stringify(recordRepairOutcome(done, modelId, completed)), true);
  } catch (e: any) {
    nativeLog.debug(`Could not record the repair outcome: ${e?.message || e}`);
  }
}

/** Ask "Check now" / "Later"; true means Check now. */
function confirmRepairOffer(title: string, message: string): boolean {
  const ps = Services.prompt;
  const flags = ps.BUTTON_POS_0 * ps.BUTTON_TITLE_IS_STRING
    + ps.BUTTON_POS_1 * ps.BUTTON_TITLE_IS_STRING
    + ps.BUTTON_POS_0_DEFAULT;
  const button = ps.confirmEx(
    Zotero.getMainWindow(), title, message, flags,
    getString('repair-offer-checkNow'), getString('repair-offer-later'), null, null, {}
  );
  return button === 0;
}

/** Estimated duration of a repair of the model, as dialog arguments. */
async function repairEstimateArgs(
  store: Pick<IVectorStore, 'countIndexedItemsWithDocumentText'>,
  modelId: string,
  indexedCount: number,
): Promise<{ minutes: number; hours: number }> {
  const fullText = await store.countIndexedItemsWithDocumentText(modelId);
  return repairDurationArgs(estimateRepairMinutes({ fullText, other: Math.max(0, indexedCount - fullText) }));
}

/**
 * Offer the repair once per model after updating (delivery C in the spec).
 *
 * - The model was already offered this repair version, or repaired: nothing.
 * - Nothing is indexed under the model: it is built entirely by this version
 *   and never needs the repair, so it is marked done without asking.
 * - An indexing run is active: nothing, and nothing recorded, so the next
 *   start asks instead.
 * - Otherwise one dialog. Either answer records the offer; "Check now" starts
 *   the repair, "Later" leaves it to the menu.
 *
 * Module-level (pitfall #6); the confirm is injectable for the self-test.
 */
async function maybeOfferRepair(
  plugin: { isIndexing(): boolean; runRepair(request: FrozenRequest): Promise<void> },
  store: Pick<IVectorStore, 'countIndexedItems' | 'countIndexedItemsWithDocumentText'>,
  confirm: (title: string, message: string) => boolean = confirmRepairOffer,
): Promise<'offered' | 'marked-done' | 'nothing'> {
  const modelId = getActiveModelId();
  const done = parseVersionMap(Zotero.Prefs.get(REPAIR_DONE_PREF, true));
  const offered = parseVersionMap(Zotero.Prefs.get(REPAIR_OFFERED_PREF, true));
  const scope = { complete: true };
  const indexedCount = await store.countIndexedItems(modelId, true, scope);
  if (!scope.complete || indexingEngine.stopped) return 'nothing';
  const decision = decideRepairOffer({ done, offered, modelId, indexedCount });

  if (decision === 'mark-done') {
    recordRepairDone(modelId, true);
    return 'marked-done';
  }
  if (decision === 'nothing' || plugin.isIndexing()) return 'nothing';

  const estimate = await repairEstimateArgs(store, modelId, indexedCount);
  if (indexingEngine.stopped) return 'nothing';
  Zotero.Prefs.set(REPAIR_OFFERED_PREF, JSON.stringify({ ...offered, [modelId]: REPAIR_VERSION }), true);
  const request = freezeRequest(modelId);
  const checkNow = confirm(
    getString('repair-offer-title'),
    describeRequest(request) + '\n\n' + getString('repair-offer-message', { count: indexedCount, ...estimate })
  );
  if (checkNow && !indexingEngine.stopped) await plugin.runRepair(request);
  return 'offered';
}

/**
 * Main plugin class
 */
class ZotSeekPlugin {
  private info: PluginInfo | null = null;
  private logger: Logger;
  private zoteroAPI: ZoteroAPI;
  public vectorStore: IVectorStore | null = null;  // Public for preference pane access
  private initialized = false;
  get indexing(): boolean { return indexingEngine.busy; }
  private cleanupNotifierID: string | null = null;
  private readonly lifecycle: PluginLifecycle;
  private readonly indexingContext: IndexingContext;

  // Context menus, toolbar button and Tools-menu strings live in each main
  // window's DOM, so every window gets its own set (issue #70). A closure
  // rather than a method: see pitfall #6 on new ZotSeekPlugin methods.
  private windowUI = new PerWindowUI<any>(
    (win) => {
      win.MozXULElement?.insertFTLIfNeeded('zotseek-menu.ftl');
      for (const view of win.ZoteroPane.libraryViews) toolbarButton.add(win, view);
      return () => toolbarButton.removeWindow(win);
    },
    (error: any, _win, phase) => this.logger.error(`Window UI ${phase} failed: ${error?.message || error}`)
  );

  // Hooks for bootstrap.js
  public hooks = {
    onStartup: () => this.onStartup(),
    onAppQuit: () => this.lifecycle.onAppQuit(),
    onShutdown: () => this.onShutdown(),
    onMainWindowLoad: (win: Window) => this.onMainWindowLoad(win),
    onMainWindowUnload: (win: Window) => this.onMainWindowUnload(win),
    onLibraryViewLoad: (win: any, view: any) => {
      if (indexingEngine.stopped) return;
      toolbarButton.add(win, view);
      void itemTreeIndexColumn.onViewReady(win.ZoteroPane, view.itemsView);
    },
    onLibraryViewUnload: (_win: Window, view: any) => toolbarButton.remove(view),
    onPrefsEvent: (type: string, data: any) => this.onPrefsEvent(type, data),
  };

  constructor() {
    this.logger = new Logger('ZotSeek');
    this.zoteroAPI = new ZoteroAPI();
    this.indexingContext = {
      logger: this.logger,
      ready: () => this.ensureStoreReady(),
      invalidate: invalidateItems,
    };
    this.lifecycle = new PluginLifecycle({
      info: () => this.info,
      logger: this.logger,
      windowUI: this.windowUI,
      registerMenus: () => registerMenus(Zotero.MenuManager, {
        search: win => searchDialogWithVTable.open(undefined, undefined, win),
        similar: (items, win) => this.onFindSimilar(items, win),
        indexSelected: items => this.onIndexSelected(items),
        indexCollection: collections => this.onIndexCollection(collections),
        updateLibrary: () => this.onIndexLibrary(),
        backfillNotes: () => this.onBackfillNotes(),
        repairIndex: () => this.onRepairIndex(),
        remove: items => this.onRemoveFromIndex(items),
      }),
      store: () => this.vectorStore ?? getVectorStore(),
      ready: this.indexingContext.ready,
      initializeCore: () => this.initializeCore(),
      registerCleanup: () => this.registerCleanupObserver(),
      unregisterCleanup: () => {
        if (this.cleanupNotifierID) getZotero()?.Notifier.unregisterObserver(this.cleanupNotifierID);
        this.cleanupNotifierID = null;
      },
      registerPreferences: () => this.registerPreferencePane(),
      startAutoIndex: () => this.initAutoIndexManager(),
      resume: () => this.checkAndOfferResume(),
      offerRepair: () => this.offerRepairAtStartup(),
      repairFailed: message => { this.lastRepairOffer = message; },
    });
    this.logger.debug('Plugin initialized');
  }

  setInfo(info: PluginInfo): void {
    this.info = info;
    this.logger.info(`Plugin version: ${info.version}`);
  }

  async onStartup(): Promise<void> {
    await this.lifecycle.start();
  }

  private async checkAndOfferResume(): Promise<void> {
    return checkAndOfferResume({
      ready: this.indexingContext.ready,
      api: this.zoteroAPI,
      backfill: makeNoteBackfillDeps,
      confirm: (title, message) => Services.prompt.confirm(getZotero().getMainWindow(), title, message),
      repair: (modelId, request) => this.runRepairWithProgress(modelId, undefined, request),
      index: (items, scope, request) => this.indexItems(items, scope, false, request),
      logger: this.logger,
    });
  }

  /**
   * Initialize auto-index manager for monitoring new items
   */
  private initAutoIndexManager(): void {
    // Set callback to index items (silent mode for auto-indexing)
    autoIndexManager.setIndexCallback(async (items: any[]) => {
      await this.indexItemsSilent(items, true);
    }, invalidateItems);

    // Set vector store reference for checking indexed status
    if (this.vectorStore) {
      autoIndexManager.setVectorStore(this.vectorStore);
    }

    // Start monitoring (respects autoIndex preference)
    autoIndexManager.start();
    this.logger.info('Auto-index manager initialized');
  }

  /**
   * Register a Notifier observer that cleans up embeddings when items are deleted or trashed.
   * This runs unconditionally (independent of the autoIndex preference) because
   * orphaned embeddings cause ghost search results — a data integrity concern.
   * Leaving a group notifies only the group, no items: the index keeps its
   * passages for a rejoin, and the cache drops the local ids it holds for them.
   */
  private registerCleanupObserver(): void {
    const Z = getZotero();
    if (!Z) return;

    this.cleanupNotifierID = Z.Notifier.registerObserver(
      cleanupObserver({
        engine: indexingEngine,
        ready: this.indexingContext.ready,
        invalidateCache: () => this.vectorStore?.invalidateCache(),
        invalidateItems,
        logger: this.logger,
      }),
      ['item', 'group'],
      'zotseek-cleanup'
    );

    this.logger.info('Cleanup observer registered (handles delete/trash events)');
  }

  private async initializeCore(): Promise<void> {
    this.logger.info('Initializing core modules...');

    // Validate the separate v34 file before exposing readers to the host.
    this.vectorStore = getVectorStore();
    await this.vectorStore.init();

    this.initialized = true;
  }

  /**
   * Ensure vector store is initialized before use
   */
  private async ensureStoreReady(): Promise<IVectorStore> {
    indexingEngine.checkRunning();
    if (!this.vectorStore) {
      this.logger.info('Getting vector store...');
      this.vectorStore = getVectorStore();
      // Update auto-index manager with vector store reference
      autoIndexManager.setVectorStore(this.vectorStore);
    }

    if (!this.vectorStore.isReady()) {
      this.logger.info('Initializing vector store...');
      try {
        await this.vectorStore.init();
        this.logger.info('Vector store initialized');
      } catch (error: any) {
        this.logger.error(`Vector store init failed: ${error?.message || error}`);
        throw error;
      }
    }
    indexingEngine.checkRunning();
    return this.vectorStore;
  }

  onMainWindowLoad(window: Window): void {
    this.logger.info('Main window loaded');
    this.windowUI.windowLoaded(window);
  }

  onMainWindowUnload(window: Window): void {
    this.logger.info('Main window unloading');
    this.windowUI.windowUnloaded(window);
  }

  /**
   * Handle preference pane events
   */
  async onPrefsEvent(type: string, data: any): Promise<void> {
    switch (type) {
      case 'load':
        if (indexingEngine.stopped) return;
        this.logger.info('Preference pane loaded');
        await preferencesManager.init(data.window);
        break;
      case 'unload':
        this.logger.info('Preference pane unloaded');
        preferencesManager.destroy();
        break;
      default:
        break;
    }
  }

  /**
   * Register the preference pane
   * Reference: https://www.zotero.org/support/dev/zotero_7_for_developers#preference_panes
   */
  private registerPreferencePane(): void {
    const Z = getZotero();
    if (!Z || !Z.PreferencePanes) {
      this.logger.warn('Zotero.PreferencePanes not available');
      return;
    }

    try {
      Z.PreferencePanes.register({
        pluginID: this.info?.id || 'zotseek@zotero.org',
        src: `${this.info?.rootURI || 'chrome://zotseek/'}content/preferences.xhtml`,
        scripts: [`${this.info?.rootURI || 'chrome://zotseek/'}content/preferences-pane.js`],
        label: getString('pref-title'),
        image: `${this.info?.rootURI || 'chrome://zotseek/'}content/icons/favicon.png`,
      });
      this.logger.info('Preference pane registered successfully');
    } catch (error) {
      this.logger.error(`Failed to register preference pane: ${error}`);
    }
  }

  /**
   * Public method to clear the index (called from preferences pane)
   */
  public async clearIndex(): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }
    return indexingEngine.maintain(() => this.confirmAndClear());
  }

  private async confirmAndClear(): Promise<void> {
    const Z = getZotero();

    const confirmed = Services.prompt.confirm(
      Z?.getMainWindow(),
      getString('indexing-clearConfirmTitle'),
      getString('indexing-clearConfirmMsg')
    );

    if (!confirmed) return;

    // Create stable progress window for clearing
    const progressWindow = new StableProgressWindow({
      title: getString('indexing-clearTitle'),
    });

    try {
      progressWindow.updateProgress(getString('indexing-initStorage'), null);
      await this.ensureStoreReady();

      if (this.vectorStore) {
        progressWindow.updateProgress(getString('indexing-deletingAll'), 50);
        await this.vectorStore.clear();
        invalidateItems();

        progressWindow.complete(getString('indexing-clearedSuccess'));
        this.logger.info('Index cleared via preferences');

        // Show additional alert for confirmation
        getZotero().getMainWindow().setTimeout(() => {
          this.showAlert(getString('indexing-clearedMsg'));
        }, 500);
      }
    } catch (error: any) {
      this.logger.error(`Failed to clear index: ${error}`);
      progressWindow.error(getString('indexing-clearFailed', { error: error.message || String(error) }), true);
      this.showAlert(getString('indexing-clearFailed', { error: error.message || String(error) }));
    }
  }

  /**
   * Update eligible items in My Library by default. Setting zotseek.indexScope
   * to 'all' adds accessible group libraries. Feeds are excluded.
   */
  public indexLibrary(): void {
    this.onIndexLibrary();
  }

  /**
   * Ask before rebuilding, then confirm the resolved library scope.
   * With eligible targets, the writer prepares the active model and pauses
   * searches before clearing every library and model. Only eligible items
   * in the confirmed scope are then indexed for the active model.
   */
  public async rebuildIndex(): Promise<void> {
    await this.onIndexLibrary(true);
  }

  /**
   * Public method to refresh stats in the preferences pane
   */
  public async refreshStats(): Promise<void> {
    const doc = getZotero()?.getMainWindow()?.document;
    if (!doc) return;

    const setText = (id: string, value: string) => {
      const el = doc.getElementById(id);
      if (el) el.textContent = value;
    };

    setText('zotseek-stat-papers', getString('indexing-loading'));

    try {
      const stats = await this.getStats();
      setText('zotseek-stat-scope', stats.scopeComplete ? '' : getString('pref-incompleteScope'));
      setText('zotseek-stat-papers', stats.indexedPapers.toLocaleString());
      setText('zotseek-stat-chunks', stats.totalChunks.toLocaleString());
      setText('zotseek-stat-avgchunks', stats.avgChunksPerPaper.toString());
      setText('zotseek-stat-storage', stats.storageSize);
      setText('zotseek-stat-dbpath', stats.databasePath || '-');
      setText('zotseek-stat-model', stats.modelId);
      setText('zotseek-stat-lastindexed', stats.lastIndexed);
    } catch (e) {
      this.logger.error(`Failed to refresh stats: ${e}`);
      setText('zotseek-stat-papers', 'Error');
    }
  }

  /**
   * Compact the database to reclaim space after migrations or deletions.
   */
  public async compactDatabase(): Promise<string> {
    await this.ensureStoreReady();
    if (!this.vectorStore) throw new Error('Store not ready');
    if (this.indexing) throw new Error('Cannot compact while indexing is in progress');

    const result = await indexingEngine.compact(this.vectorStore);
    const beforeMB = (result.beforeBytes / (1024 * 1024)).toFixed(1);
    const afterMB = (result.afterBytes / (1024 * 1024)).toFixed(1);
    const savedMB = ((result.beforeBytes - result.afterBytes) / (1024 * 1024)).toFixed(1);
    return getString('indexing-compacted', { before: Number(beforeMB), after: Number(afterMB), saved: Number(savedMB) });
  }

  /**
   * Public method to get index statistics (called from preferences pane)
   */
  public async getStats(): Promise<IndexStatistics> {
    return getIndexStatistics(this.indexingContext.ready, this.logger);
  }

  /**
   * Index selected items for semantic search
   */
  private async onIndexSelected(selectedItems: any[]): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }

    const Z = getZotero();
    if (!Z) return;

    if (selectedItems.length === 0) {
      this.showAlert(getString('indexing-selectItems'));
      return;
    }

    this.logger.info(`Indexing ${selectedItems.length} selected items`);
    await this.indexItems(selectedItems);
  }

  /**
   * Index current collection
   * Reference: https://windingwind.github.io/doc-for-zotero-plugin-dev/main/collection-operations.html
   */
  private async onIndexCollection(collections: any[]): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }

    const Z = getZotero();
    if (!Z) return;

    if (collections.length === 0) {
      this.showAlert(getString('indexing-selectCollection'));
      return;
    }

    let items: any[];
    try {
      items = await collectCollectionItems(
        this.zoteroAPI,
        collections.map((c: any) => ({ libraryId: c.libraryID, collectionId: c.id })),
      );
    } catch (error) {
      this.showAlert(getString('indexing-failed', { error: String(error) }));
      return;
    }
    if (items.length === 0) {
      this.showAlert(collections.length === 1
        ? getString('indexing-emptyCollection', { name: collections[0].name })
        : getString('indexing-emptyCollections', { count: collections.length }));
      return;
    }

    // Keep the single-collection scope shape: it is what 1.19.0 wrote, so a
    // pending marker stays readable across the upgrade, and it gives the
    // resume prompt a collection name instead of a bare count.
    const scope: BulkScope = collections.length === 1
      ? { type: 'collection', libraryId: collections[0].libraryID, collectionId: collections[0].id }
      : {
        type: 'collections',
        collections: collections.map((c: any) => ({ libraryId: c.libraryID, collectionId: c.id })),
      };

    const label = collections.map((c: any) => `"${c.name}"`).join(', ');
    this.logger.info(`Indexing ${collections.length} collection(s) ${label} (${items.length} items)`);
    await this.indexItems(items, scope);
  }

  /**
   * Read the user's index scope preference.
   * Only 'all' adds accessible groups. Missing or invalid values use 'user'.
   */
  private getIndexScope(): 'user' | 'all' {
    const Z = getZotero();
    try {
      const scope = Z?.Prefs.get('zotseek.indexScope', true);
      if (scope === 'all') return 'all';
    } catch (e: any) {
      this.logger.debug(`Could not read indexScope pref: ${e?.message || e}`);
    }
    return 'user';
  }

  /**
   * Update Entire Library selects My Library by default and adds accessible
   * groups only for 'all'. Item filters apply within that scope.
   */

  private async onIndexLibrary(rebuild = false): Promise<void> {
    try {
      const result = await runLibraryIndex(this.indexingContext, () => this.confirmLibrary(rebuild), rebuild);
      if (result.status === 'busy') this.showAlert(getString('indexing-alreadyInProgress'));
    } catch (error: any) {
      this.showAlert(getString('indexing-failed', { error: error?.message || String(error) }));
    }
  }

  private async confirmLibrary(rebuild: boolean) {
    const Z = getZotero();
    if (!Z) return;
    if (rebuild && !Services.prompt.confirm(
      Z.getMainWindow(), getString('indexing-rebuildConfirmTitle'), getString('indexing-rebuildConfirmMsg')
    )) return;

    const scope = this.getIndexScope();
    const userLibraryID = Z.Libraries.userLibraryID;

    let items: any[];
    let bulkScope: BulkScope;
    let scopeLabel: string;
    try {
      if (scope === 'all') {
        this.logger.info('Indexing all libraries');
        items = await this.zoteroAPI.getAllLibraryItems();
        bulkScope = { type: 'all-libraries' };
        scopeLabel = getString('indexing-scopeAll');
      } else {
        this.logger.info('Indexing user library only');
        items = await this.zoteroAPI.getLibraryItems(userLibraryID);
        bulkScope = { type: 'library', libraryId: userLibraryID };
        scopeLabel = getString('indexing-scopeUser');
      }
    } catch (error) {
      this.showAlert(getString('indexing-failed', { error: String(error) }));
      return;
    }
    if (indexingEngine.stopped) return;
    this.logger.info(`Found ${items.length} items to index`);

    const confirmed = Services.prompt.confirm(
      Z.getMainWindow(),
      getString(rebuild ? 'indexing-rebuildConfirmTitle' : 'indexing-updateTitle'),
      getString(rebuild ? 'indexing-rebuildScope' : 'indexing-updateConfirmMsg', { scope: scopeLabel })
    );

    if (!confirmed) return;

    return { items, scope: bulkScope };
  }

  /**
   * Backfill note text into items that are already in the index.
   *
   * Restrict the pass to indexed parents with child notes. The same
   * fingerprint and retry checks apply as for a library update.
   */
  private async onBackfillNotes(): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }

    const Z = getZotero();
    if (!Z) return;

    // With note indexing off, every candidate would be re-indexed to produce
    // exactly the chunks it already has. Nothing to do but say so.
    if (!isNoteIndexingEnabled()) {
      this.showAlert(getString('notesBackfill-disabled'));
      return;
    }

    // Same scope rule as Update Library Index, resolved to concrete library
    // ids so the resume marker is not at the mercy of a later pref change.
    const libraryIds = this.getIndexScope() === 'all'
      ? this.zoteroAPI.getAllLibraries().map((lib) => lib.libraryID)
      : [Z.Libraries.userLibraryID];

    await this.ensureStoreReady();
    if (!this.vectorStore) return;

    showQuickNotification(getString('notesBackfill-scanning'), 'default');
    const candidates = await collectNoteBackfillItems(
      this.zoteroAPI,
      libraryIds,
      makeNoteBackfillDeps(this.vectorStore),
    );
    this.logger.info(
      `Notes backfill: ${candidates.length} indexed item(s) with notes across ${libraryIds.length} library/libraries`
    );

    if (indexingEngine.stopped) return;
    if (candidates.length === 0) {
      this.showAlert(getString('notesBackfill-none'));
      return;
    }

    const confirmed = Services.prompt.confirm(
      Z.getMainWindow(),
      getString('notesBackfill-title'),
      getString('notesBackfill-confirmMsg', { count: candidates.length })
    );
    if (!confirmed) return;

    await this.indexItems(candidates, { type: 'notes-backfill', libraryIds });
  }

  /**
   * Verify and Repair Index (menu): confirm, then check every item indexed
   * with the active model and rewrite the ones that no longer match.
   */
  public async onRepairIndex(): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }
    return indexingEngine.run(() => this.confirmAndRepair());
  }

  private async confirmAndRepair(): Promise<void> {
    const Z = getZotero();
    if (!Z) return;
    await this.ensureStoreReady();
    if (!this.vectorStore) return;

    const modelId = getActiveModelId();
    const request = freezeRequest(modelId);
    const scope = { complete: true };
    const count = await this.vectorStore.countIndexedItems(modelId, true, scope);
    if (count === 0) {
      this.showAlert(getString(scope.complete ? 'repair-none' : 'pref-incompleteScope'));
      return;
    }
    const estimate = await repairEstimateArgs(this.vectorStore, modelId, count);
    if (indexingEngine.stopped) return;
    const confirmed = Services.prompt.confirm(
      Z.getMainWindow(),
      getString('repair-title'),
      (scope.complete ? '' : getString('repair-incompleteScope') + '\n\n') +
        describeRequest(request) + '\n\n' +
        getString('repair-confirmMsg', { count, ...estimate })
    );
    if (!confirmed) return;
    await this.repairItems(modelId, undefined, request);
  }

  /**
   * Outcome of the last startup repair offer, for diagnostics: the debug log
   * of a dev session is reset when the self-test harness mounts, after it.
   */
  public lastRepairOffer: string = 'not run';

  /** The startup side of the one-time repair offer; skipped while a run is pending. */
  public async offerRepairAtStartup(): Promise<void> {
    const Z = getZotero();
    if (!Z) return;
    try {
      if (Z.Prefs.get(PENDING_INDEX_SCOPE, true)) {
        this.lastRepairOffer = 'skipped: a run is pending';
        return;
      }
    } catch { /* no marker */ }
    await this.ensureStoreReady();
    if (!this.vectorStore) return;
    this.lastRepairOffer = 'asking';
    const outcome = await maybeOfferRepair(
      {
        isIndexing: () => this.indexing,
        runRepair: request => this.runRepairWithProgress(request.modelId, undefined, request),
      },
      this.vectorStore,
    );
    this.lastRepairOffer = outcome;
    this.logger.info(`Repair offer at startup: ${outcome}`);
  }

  /**
   * Run the repair for a model with the progress window, and record the model
   * as done when the pass completes. Shared by the menu, the one-time offer and
   * crash resume.
   *
   * @param items Check only these items (diagnostics); a partial run never
   *   marks the model as done.
   */
  public async runRepairWithProgress(modelId: string, items?: any[], request = freezeRequest(modelId)): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }
    return indexingEngine.run(() => this.repairItems(modelId, items, request));
  }

  private async repairItems(modelId: string, items?: any[], request = freezeRequest(modelId)): Promise<void> {
    await this.ensureStoreReady();
    if (!this.vectorStore) return;
    const startedAt = Date.now();
    const progress = new StableProgressWindow({
      title: getString('repair-title'),
      cancelCallback: () => this.logger.info('Repair cancelled by user'),
    });
    try {
      progress.updateProgress(getString('repair-starting'), null);
      const { summary, completed, scopeComplete, cancelled } = await runIndexRepair({
        store: this.vectorStore, logger: this.logger, modelId, progress, items, request,
      }, invalidateItems);
      if (indexingEngine.stopped) return;
      recordRepairDone(modelId, completed && scopeComplete);
      if (!completed) {
        if (cancelled || progress.isCancelled()) {
          showQuickNotification(getString('repair-cancelled'), 'default', 3000);
        } else {
          progress.error(getString('repair-modelChanged'), true);
        }
        return;
      }

      const tick = 'success';
      progress.setHeadline(getString('repair-complete'));
      if (!items && !scopeComplete) progress.addLine(getString('repair-incompleteScope'), 'warning');
      progress.addLine(getString('repair-summaryChecked', { checked: summary.checked, repaired: summary.repaired }), tick);
      if (summary.repaired > 0) {
        progress.addLine(getString('repair-summaryReasons', {
          changed: summary.reasons['content-changed'],
          missing: summary.reasons['chunk-count-differs'],
          notes: summary.reasons['note-links-missing'],
        }));
        progress.addLine(getString('repair-summaryChunks', { embedded: summary.chunksEmbedded, reused: summary.chunksReused }));
      }
      const skipped = summary.skippedMissing + summary.skippedUnreadable + summary.keptUnreachable;
      if (skipped > 0) {
        progress.addLine(getString('repair-summarySkipped', { count: skipped }));
      }
      if (summary.retryLater > 0) {
        progress.addLine(getString('repair-summaryRetry', { retry: summary.retryLater }), 'warning');
      }
      progress.addLine(getString('indexing-completeDuration', { duration: formatDuration(Date.now() - startedAt) }), tick);
      progress.complete(getString('repair-complete'), true);
    } catch (error: any) {
      if (indexingEngine.stopped) return;
      const message = error?.message || String(error);
      this.logger.error(`Repair failed: ${message}`);
      if (error?.stack) nativeLog.debug(error.stack);
      progress.error(getString('repair-failed', { error: message }), true);
      this.showAlert(getString('repair-failed', { error: message }));
    }
  }


  /**
   * Remove selected items from the ZotSeek index
   */
  private async onRemoveFromIndex(selectedItems: any[]): Promise<void> {
    const Z = getZotero();
    if (!Z) return;

    if (selectedItems.length === 0) {
      showQuickNotification(getString('indexing-noItemsSelected'), 'default');
      return;
    }

    try {
      await this.ensureStoreReady();
      if (!this.vectorStore) return;

      const ids = selectedItems.filter(item => item.isRegularItem()).map(item => item.id);
      const removed = await indexingEngine.removeItems(this.vectorStore, ids);
      if (removed) invalidateItems(ids);
      const msg = removed > 0
        ? getString('indexing-removedItems', { count: removed })
        : getString('indexing-notInIndex');
      showQuickNotification(msg, removed > 0 ? 'success' : 'default');
      this.logger.info(msg);
    } catch (error: any) {
      this.logger.error(`Failed to remove from index: ${error?.message || error}`);
      showQuickNotification(getString('indexing-removeFailed'), 'fail');
    }
  }

  /**
   * Recheck the requested sources with one frozen model and configuration.
   * Each checkpoint commits at most ten parents.
   *
   * @param scope - Optional scope marker used to persist "this bulk run is in
   *                progress" so the next startup can offer to resume it after
   *                a crash or sleep. Pass undefined for one-off runs.
   */
  private async indexItems(items: any[], scope?: BulkScope, rebuild = false, request?: FrozenRequest): Promise<void> {
    try {
      const outcome = await runBulkIndex(this.indexingContext, items, scope, rebuild, indexingEngine, request);
      if (outcome.status === 'busy') this.showAlert(getString('indexing-alreadyInProgress'));
    } catch (error: any) {
      this.showAlert(getString('indexing-failed', { error: error?.message || String(error) }));
    }
  }

  private async indexItemsSilent(items: any[], fromNotifier = false): Promise<void> {
    return indexingEngine.auto(items, async current => {
      if (fromNotifier && !Zotero.Prefs.get('zotseek.autoIndex', true)) return;
      await runAutoIndex(this.indexingContext, current);
    });
  }

  /**
   * Find papers similar to selected item
   */
  private async onFindSimilar(selectedItems: any[], owner: Window | null): Promise<void> {
    this.logger.info('Find Similar Documents triggered');

    const Z = getZotero();
    if (!Z) return;

    if (selectedItems.length === 0) {
      this.showAlert(getString('indexing-noItemsSelected'));
      return;
    }

    const item = selectedItems[0];
    const identity = identityFromItem(item);
    const available = () => {
      const access = identity && resolveItemAccess(identity);
      return access?.state === 'ready' && access.itemId === item.id;
    };
    if (!available()) return;
    this.logger.info(`Finding papers similar to item ${item.id}`);

    try {
      // Ensure store is ready
      await this.ensureStoreReady();

      // Check if item is indexed
      this.logger.debug(`Checking if item ${item.id} is indexed...`);
      const isIndexed = await this.vectorStore!.isIndexed(item.id);
      this.logger.debug(`isIndexed result: ${isIndexed}`);

      if (!available()) return;
      if (!isIndexed) {
        const title = itemTitle(item);
        const indexNow = Services.prompt.confirm(
          Z.getMainWindow(),
          getString('indexing-missing'),
          getString('indexing-offer', { title })
        );

        if (indexNow && available()) {
          await this.indexItems([item]);
          if (!await this.vectorStore!.isIndexed(item.id)) return;
        } else {
          return;
        }
      }

      // Open the similar documents dialog
      if (available()) similarDocumentsWrapper.open(item, owner);

    } catch (error) {
      this.logger.error(`Find similar failed: ${error}`);
      this.showAlert(getString('search-failed', { error: String(error) }));
    }
  }

  /**
   * Show alert dialog using proper Zotero/Mozilla prompt service
   */
  private showAlert(message: string, title = 'ZotSeek'): void {
    if (indexingEngine.stopped) return;
    const Z = getZotero();
    const win = Z?.getMainWindow();
    if (!win) return;

    try {
      // Use Mozilla's prompt service for proper titled dialogs
      const ps = Services.prompt;
      if (ps) {
        ps.alert(win, title, message);
      } else {
        // Fallback to window.alert if Services not available
        win.alert(message);
      }
    } catch (error) {
      this.logger.error('Failed to show alert:', error);
    }
  }

  onShutdown() {
    this.initialized = false;
    return this.lifecycle.stop();
  }

  /**
   * Index items that are missing coverage for the currently active embedding
   * model, without touching other models' existing chunks.
   *
   * Called from the preferences pane after the user switches models and
   * confirms the background re-index prompt.
   */
  public async reindexForActiveModel(): Promise<void> {
    if (this.indexing) {
      this.logger.debug('reindexForActiveModel: indexing already in progress, skipping');
      return;
    }

    return indexingEngine.run(() => this.runModelIndex());
  }

  private async runModelIndex(): Promise<void> {
    const Z = getZotero();
    // Capture once — used for getItemsMissingModel and logging; embed() returns
    // the modelId it actually used so chunks carry it rather than this snapshot.
    const activeModelId = getActiveModelId();
    const request = freezeRequest(activeModelId);

    const progressWin = new StableProgressWindow({
      title: getString('indexing-progressTitle'),
      cancelCallback: () => this.logger.info('Model coverage cancelled'),
    });
    progressWin.updateProgress(getString('model-lookup'));

    try {
      await this.ensureStoreReady();

      // A model indexed from nothing by this version needs no repair pass.
      const scope = { complete: true };
      const count = await this.vectorStore!.countIndexedItems(activeModelId, false, scope);
      const { missing, targets: zoteroItems } = await indexingEngine.missingCoverage(this.vectorStore!, activeModelId, scope);
      const startedEmpty = scope.complete && count === 0;
      if (missing === 0) {
        progressWin.complete(getString(scope.complete ? 'model-covered' : 'pref-incompleteScope'));

        return;
      }

      if (zoteroItems.length === 0) {

        progressWin.complete(getString('indexing-allExcluded'));

        return;
      }

      progressWin.updateProgress(getString('indexing-loadingModel'));
      const { recorded: totalItemsIndexed, chunks: totalChunksIndexed, failed: totalFailedChunks } =
        await indexingEngine.process(this.vectorStore!, this.logger, zoteroItems, activeModelId, {
          kind: 'model', request,
          checkpoint: async () => {
            await progressWin.waitIfPaused();
            if (progressWin.isCancelled()) throw new Error('Model coverage cancelled');
          },
          onStart: batch => progressWin.updateProgress(getString('indexing-batchExtracting', { current: batch.number, total: batch.total })),
          onEmbedding: batch => progressWin.updateProgress(getString('indexing-batchEmbedding', { current: batch.number, total: batch.total })),
          onSaving: batch => progressWin.updateProgress(getString('indexing-batchSaving', { current: batch.number, total: batch.total })),
        }, invalidateItems);
      this.logger.info(`reindexForActiveModel: indexed ${totalItemsIndexed} items (${totalChunksIndexed} chunks, ${totalFailedChunks} failed) for model ${activeModelId}`);
      if (startedEmpty && totalFailedChunks === 0 && totalItemsIndexed === missing) recordRepairDone(activeModelId, true);

      progressWin.complete(totalFailedChunks > 0
        ? getString('indexing-chunksIndexedWithFailed', { count: totalChunksIndexed, failed: totalFailedChunks })
        : getString('indexing-chunksIndexed', { count: totalChunksIndexed }));


    } catch (error: any) {
      if (error instanceof ReductionDeclined) {
        progressWin.complete(getString('indexing-cancelled'));
        return;
      }
      if (progressWin.isCancelled()) return;
      this.logger.error(`reindexForActiveModel failed: ${error?.message || error}`);

      progressWin.error(getString('action-error', { error: error?.message || String(error) }), true);

    }
  }

  // Public API for other plugins/scripts
  public api = {
    ...searchService,
    indexItems: (items: any[]) => runBulkIndex(this.indexingContext, items),
    getStats: async () => (await this.ensureStoreReady()).getStats(),
    compactDatabase: () => this.compactDatabase(),
    getReclaimableBytes: () => this.vectorStore?.getReclaimableBytes?.() ?? Promise.resolve(0),
    isReady: () => this.initialized && embeddingPipeline.isReady() && embeddingPipeline.getModelId() === getActiveModelId(),
    reindexForActiveModel: () => this.reindexForActiveModel(),
  };
}

// Create plugin instance
const addon = new ZotSeekPlugin();

// Development-only entry imports these without installing global test hooks in production.
export { addon, invalidateItems, maybeOfferRepair };

// Also expose on _globalThis for bootstrap access
if (typeof _globalThis !== 'undefined') {
  _globalThis.addon = addon;
}
