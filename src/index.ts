/**
 * ZotSeek - Semantic Search for Zotero
 *
 * Main entry point for the plugin.
 */

// Access Zotero through the global context set by bootstrap
declare const _globalThis: any;
declare const Zotero: any;
declare const Services: any;  // Zotero 8 global Services object

// Import core modules
import { getVectorStore, IVectorStore } from './core/storage-factory';
import { embeddingPipeline } from './core/embedding-pipeline';
import { searchService } from './core/search-service';
import type { SearchResult } from './core/search-engine';
import { indexingEngine, PENDING_INDEX_SCOPE } from './core/indexing-engine';
import { hasExcludeTag } from './core/indexing-targets';
import { runIndexRepair, type RepairContext } from './core/index-repair';
import { ZoteroAPI } from './utils/zotero-api';
import { getIndexingMode } from './utils/chunker';
import { getZotero } from './utils/zotero-helper';
import { itemTitle } from './utils/item-metadata';
import { autoIndexManager, isNoteIndexingEnabled } from './core/auto-index-manager';
import { getString } from './utils/locale';
// Use stable progress window from toolkit to avoid crashes
import { StableProgressWindow, showQuickNotification } from './utils/stable-progress';
// UI components
import { searchDialogWithVTable } from './ui/search-dialog-with-vtable';
import { similarDocumentsWrapper } from './ui/similar-documents-wrapper';
import { toolbarButton } from './ui/toolbar-button';
import { shouldShowCollectionMenu } from './ui/collection-menu';
import { PerWindowUI } from './ui/per-window-ui';
import { itemTreeIndexColumn } from './ui/item-tree-column';
import { preferencesManager } from './ui/preferences';
import { identityFromItem } from './core/identity-resolver';
import { getActiveModelId } from './core/model-registry';
import {
  parseVersionMap, recordRepairOutcome, estimateRepairMinutes,
  decideRepairOffer, REPAIR_VERSION, repairDurationArgs,
} from './core/index-integrity';
import { PluginLifecycle, type PluginInfo } from './plugin-lifecycle';
import { getIndexStatistics, formatDuration, type IndexStatistics } from './core/index-statistics';
import { checkAndOfferResume, type BulkScope } from './core/indexing-resume';
import { runBulkIndex } from './ui/bulk-index-controller';
import { runAutoIndex } from './ui/auto-index-controller';
import type { IndexingContext } from './ui/indexing-context';

// Task suites: imported for registration side effects only.
import './dev/suites/task-1-identity-resolver';
import './dev/suites/task-6-write-delete';
import './dev/suites/task-7-lookups';
import './dev/suites/task-8-reads';
import './dev/suites/task-9-status-map';
import './dev/suites/task-10-housekeeping';
import './dev/suites/task-13-search';
import './dev/suites/mcp-server';
import './dev/suites/task-37a-model-registry';
import './dev/suites/task-37b-schema-v9';
import './dev/suites/task-37c-model-aware-store';
import './dev/suites/task-37d-partitioned-search';
import './dev/suites/task-37e-model-download';
import './dev/suites/task-50-note-reuse';
import './dev/suites/task-50-note-identity';
import './dev/suites/task-42a-loopback';
import './dev/suites/task-42b-server-registry';
import './dev/suites/task-42c-server-client';
import './dev/suites/task-47-z10-db-hooks';
import './dev/suites/task-44-hybrid-backfill';
import './dev/suites/task-53-store';
import './dev/suites/task-53-partial-write';
import './dev/suites/task-53-repair';
import { collectCollectionItems } from './utils/collection-items';
import { collectNoteBackfillItems, NoteBackfillDeps } from './utils/note-backfill';
import { cleanupObserver } from './core/index-cleanup-observer';

/**
 * Simple logger - only uses Zotero.debug (no console)
 */
class Logger {
  private prefix: string;

  constructor(prefix: string) {
    this.prefix = `[${prefix}]`;
  }

  private log(level: string, ...args: any[]): void {
    const msg = `${this.prefix} [${level}] ${args.join(' ')}`;
    const Z = getZotero();
    if (Z && Z.debug) {
      Z.debug(msg);
    }
  }

  info(...args: any[]): void {
    this.log('INFO', ...args);
  }

  warn(...args: any[]): void {
    this.log('WARN', ...args);
  }

  error(...args: any[]): void {
    this.log('ERROR', ...args);
  }

  debug(...args: any[]): void {
    this.log('DEBUG', ...args);
  }
}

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
    onError: (message: string) => Zotero.debug(`[ZotSeek] ${message}`),
  };
}

function invalidateItems(ids: number[]): void {
  itemTreeIndexColumn.invalidate(ids);
}

const REPAIR_DONE_PREF = 'zotseek.repair.done';
const REPAIR_OFFERED_PREF = 'zotseek.repair.offered';

/** Record a finished repair for the model, so it is neither offered nor needed again. */
function recordRepairDone(modelId: string, completed: boolean): void {
  if (!completed) return;
  try {
    const done = parseVersionMap(Zotero.Prefs.get(REPAIR_DONE_PREF, true));
    Zotero.Prefs.set(REPAIR_DONE_PREF, JSON.stringify(recordRepairOutcome(done, modelId, completed)), true);
  } catch (e: any) {
    Zotero.debug(`[ZotSeek] Could not record the repair outcome: ${e?.message || e}`);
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
  plugin: { isIndexing(): boolean; runRepair(): Promise<void> },
  store: Pick<IVectorStore, 'countIndexedItems' | 'countIndexedItemsWithDocumentText'>,
  confirm: (title: string, message: string) => boolean = confirmRepairOffer,
): Promise<'offered' | 'marked-done' | 'nothing'> {
  const modelId = getActiveModelId();
  const done = parseVersionMap(Zotero.Prefs.get(REPAIR_DONE_PREF, true));
  const offered = parseVersionMap(Zotero.Prefs.get(REPAIR_OFFERED_PREF, true));
  const indexedCount = await store.countIndexedItems(modelId);
  const decision = decideRepairOffer({ done, offered, modelId, indexedCount });

  if (decision === 'mark-done') {
    recordRepairDone(modelId, true);
    return 'marked-done';
  }
  if (decision === 'nothing' || plugin.isIndexing()) return 'nothing';

  Zotero.Prefs.set(REPAIR_OFFERED_PREF, JSON.stringify({ ...offered, [modelId]: REPAIR_VERSION }), true);
  const checkNow = confirm(
    getString('repair-offer-title'),
    getString('repair-offer-message', { count: indexedCount, ...(await repairEstimateArgs(store, modelId, indexedCount)) })
  );
  if (checkNow) await plugin.runRepair();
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
      const removeMenus = this.registerWithXUL(win);
      toolbarButton.add(win);
      return () => {
        removeMenus();
        toolbarButton.remove(win);
      };
    },
    (error: any, _win, phase) => this.logger.error(`Window UI ${phase} failed: ${error?.message || error}`)
  );

  // Hooks for bootstrap.js
  public hooks = {
    onStartup: () => this.onStartup(),
    onShutdown: () => this.onShutdown(),
    onMainWindowLoad: (win: Window) => this.onMainWindowLoad(win),
    onMainWindowUnload: (win: Window) => this.onMainWindowUnload(win),
    // Zotero 11: each library tab has its own items toolbar, and none exists yet
    // when onMainWindowLoad runs
    onLibraryViewLoad: (win: Window) => toolbarButton.add(win),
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
      store: () => this.vectorStore,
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
    this.logger.debug('Plugin initialized with ZoteroToolkit logging');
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
      repair: modelId => this.runRepairWithProgress(modelId),
      index: (items, scope) => this.indexItems(items, scope),
      logger: this.logger,
    });
  }

  /**
   * Initialize auto-index manager for monitoring new items
   */
  private initAutoIndexManager(): void {
    // Set callback to index items (silent mode for auto-indexing)
    autoIndexManager.setIndexCallback(async (items: any[]) => {
      await this.indexItemsSilent(items);
    });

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

    // Get SQLite vector store (lazy initialization)
    this.vectorStore = getVectorStore();

    // Don't initialize store on startup - do it lazily on first use
    this.logger.info('Vector store configured (will initialize on first use)');

    this.initialized = true;
  }

  /**
   * Ensure vector store is initialized before use
   */
  private async ensureStoreReady(): Promise<IVectorStore> {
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
   * Add ZotSeek's entries to one main window's item and collection context
   * menus, and return a function that removes them again.
   * Note: MenuManager API requires l10nID (localization) for labels, so these
   * use XUL injection with plain text labels.
   */
  private registerWithXUL(win: any): () => void {
    this.logger.info('Registering menus via XUL injection');

    const doc = win.document;
    let collectionMenuPopupHandler: ((event: Event) => void) | null = null;
    const remove = () => {
      const ids = [
        'zotseek-find-similar',
        'zotseek-submenu',
        'zotseek-separator',
        'zotseek-collection-submenu',
        'zotseek-collection-separator',
      ];
      for (const id of ids) {
        doc.getElementById(id)?.remove();
      }
      if (collectionMenuPopupHandler) {
        doc.getElementById('zotero-collectionmenu')
          ?.removeEventListener('popupshowing', collectionMenuPopupHandler);
      }
      this.logger.debug('XUL elements removed');
    };

    // Collection-pane menu (issue #61). Registered before the item menu so a
    // missing item menu cannot take it down with it.
    const collectionMenu = doc.getElementById('zotero-collectionmenu');
    if (!collectionMenu) {
      this.logger.warn('Could not find zotero-collectionmenu');
    } else if (!doc.getElementById('zotseek-collection-submenu')) {
      const collectionSeparator = doc.createXULElement('menuseparator');
      collectionSeparator.id = 'zotseek-collection-separator';

      const collectionSubmenu = doc.createXULElement('menu');
      collectionSubmenu.id = 'zotseek-collection-submenu';
      collectionSubmenu.setAttribute('label', getString('menu-submenu'));

      const collectionSubmenuPopup = doc.createXULElement('menupopup');
      collectionSubmenuPopup.id = 'zotseek-collection-submenu-popup';
      collectionSubmenu.appendChild(collectionSubmenuPopup);

      const collectionOpenSearchItem = doc.createXULElement('menuitem');
      collectionOpenSearchItem.id = 'zotseek-collection-open-dialog';
      collectionOpenSearchItem.setAttribute('label', getString('menu-openZotSeek'));
      collectionOpenSearchItem.addEventListener('command', () => searchDialogWithVTable.open());

      const collectionSubmenuSeparator = doc.createXULElement('menuseparator');
      collectionSubmenuSeparator.id = 'zotseek-collection-submenu-separator';

      const collectionIndexItem = doc.createXULElement('menuitem');
      collectionIndexItem.id = 'zotseek-collection-index-collection';
      collectionIndexItem.setAttribute('label', getString('menu-indexCollection'));
      collectionIndexItem.addEventListener('command', () => this.onIndexCollection());

      const collectionIndexLibraryItem = doc.createXULElement('menuitem');
      collectionIndexLibraryItem.id = 'zotseek-collection-index-library';
      collectionIndexLibraryItem.setAttribute('label', getString('menu-updateLibrary'));
      collectionIndexLibraryItem.addEventListener('command', () => this.onIndexLibrary());

      collectionSubmenuPopup.appendChild(collectionOpenSearchItem);
      collectionSubmenuPopup.appendChild(collectionSubmenuSeparator);
      collectionSubmenuPopup.appendChild(collectionIndexItem);
      collectionSubmenuPopup.appendChild(collectionIndexLibraryItem);

      collectionMenu.appendChild(collectionSeparator);
      collectionMenu.appendChild(collectionSubmenu);

      // Zotero only toggles the menu entries it owns, so ours would otherwise
      // show on libraries, feeds, saved searches and the trash too. The
      // selection is final by now: Zotero awaits buildCollectionContextMenu()
      // before it opens the popup.
      collectionMenuPopupHandler = (event: Event) => {
        if (event.target !== collectionMenu) return;
        const hidden = !shouldShowCollectionMenu(win.ZoteroPane);
        collectionSeparator.hidden = hidden;
        collectionSubmenu.hidden = hidden;
      };
      collectionMenu.addEventListener('popupshowing', collectionMenuPopupHandler);
    }

    const itemMenu = doc.getElementById('zotero-itemmenu');

    if (!itemMenu) {
      this.logger.warn('Could not find zotero-itemmenu');
      return remove;
    }

    // Check if already registered
    if (doc.getElementById('zotseek-find-similar')) {
      this.logger.debug('Context menu already registered');
      return remove;
    }

    // Create separator
    const separator = doc.createXULElement('menuseparator');
    separator.id = 'zotseek-separator';

    // Create "Find Similar Documents" menu item (stays at top level: the one
    // action that operates on the specific right-clicked item, and the most
    // frequently used, so it should not cost an extra hover)
    const findSimilarItem = doc.createXULElement('menuitem');
    findSimilarItem.id = 'zotseek-find-similar';
    findSimilarItem.setAttribute('label', getString('menu-findSimilar'));
    findSimilarItem.addEventListener('command', () => this.onFindSimilar());

    // Create the "ZotSeek" submenu that holds every other action
    const submenu = doc.createXULElement('menu');
    submenu.id = 'zotseek-submenu';
    submenu.setAttribute('label', getString('menu-submenu'));

    const submenuPopup = doc.createXULElement('menupopup');
    submenuPopup.id = 'zotseek-submenu-popup';
    submenu.appendChild(submenuPopup);

    // Create "Open ZotSeek" menu item for general search
    const openSearchItem = doc.createXULElement('menuitem');
    openSearchItem.id = 'zotseek-open-dialog';
    openSearchItem.setAttribute('label', getString('menu-openZotSeek'));
    openSearchItem.addEventListener('command', () => searchDialogWithVTable.open());

    const submenuSeparator1 = doc.createXULElement('menuseparator');
    submenuSeparator1.id = 'zotseek-submenu-separator-1';

    // Create "Index Selected" menu item
    const indexSelectedItem = doc.createXULElement('menuitem');
    indexSelectedItem.id = 'zotseek-index-selected';
    indexSelectedItem.setAttribute('label', getString('menu-indexSelected'));
    indexSelectedItem.addEventListener('command', () => this.onIndexSelected());

    // Create "Index Collection" menu item
    const indexCollectionItem = doc.createXULElement('menuitem');
    indexCollectionItem.id = 'zotseek-index-collection';
    indexCollectionItem.setAttribute('label', getString('menu-indexCollection'));
    indexCollectionItem.addEventListener('command', () => this.onIndexCollection());

    // Create "Index Library" menu item
    const indexLibraryItem = doc.createXULElement('menuitem');
    indexLibraryItem.id = 'zotseek-index-library';
    indexLibraryItem.setAttribute('label', getString('menu-updateLibrary'));
    indexLibraryItem.addEventListener('command', () => this.onIndexLibrary());

    // Create "Add Note Text to Index" menu item
    const backfillNotesItem = doc.createXULElement('menuitem');
    backfillNotesItem.id = 'zotseek-backfill-notes';
    backfillNotesItem.setAttribute('label', getString('menu-backfillNotes'));
    backfillNotesItem.addEventListener('command', () => this.onBackfillNotes());

    // Create "Verify and Repair Index" menu item
    const repairIndexItem = doc.createXULElement('menuitem');
    repairIndexItem.id = 'zotseek-repair-index';
    repairIndexItem.setAttribute('label', getString('menu-repairIndex'));
    repairIndexItem.addEventListener('command', () => this.onRepairIndex());

    const submenuSeparator2 = doc.createXULElement('menuseparator');
    submenuSeparator2.id = 'zotseek-submenu-separator-2';

    // Create "Remove from Index" menu item
    const removeFromIndexItem = doc.createXULElement('menuitem');
    removeFromIndexItem.id = 'zotseek-remove-from-index';
    removeFromIndexItem.setAttribute('label', getString('menu-removeFromIndex'));
    removeFromIndexItem.addEventListener('command', () => this.onRemoveFromIndex());

    submenuPopup.appendChild(openSearchItem);
    submenuPopup.appendChild(submenuSeparator1);
    submenuPopup.appendChild(indexSelectedItem);
    submenuPopup.appendChild(indexCollectionItem);
    submenuPopup.appendChild(indexLibraryItem);
    submenuPopup.appendChild(backfillNotesItem);
    submenuPopup.appendChild(repairIndexItem);
    submenuPopup.appendChild(submenuSeparator2);
    submenuPopup.appendChild(removeFromIndexItem);

    itemMenu.appendChild(separator);
    itemMenu.appendChild(findSimilarItem);
    itemMenu.appendChild(submenu);

    this.logger.info('Context menu registered successfully');
    return remove;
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
        await indexingEngine.clear(this.vectorStore);

        progressWindow.complete(getString('indexing-clearedSuccess'));
        this.logger.info('Index cleared via preferences');

        // Show additional alert for confirmation
        setTimeout(() => {
          this.showAlert(getString('indexing-clearedMsg'));
        }, 500);
      }
    } catch (error: any) {
      this.logger.error(`Failed to clear index: ${error}`);
      progressWindow.error(`Failed to clear index: ${error.message || error}`, true);
      this.showAlert(`Failed to clear index: ${error.message || error}`);
    }
  }

  /**
   * Public method to index all libraries (called from preferences pane)
   */
  public indexLibrary(): void {
    this.onIndexLibrary();
  }

  /**
   * Public method to rebuild the index (clear + reindex)
   * This ensures the new indexing mode setting is applied
   */
  public async rebuildIndex(): Promise<void> {
    const Z = getZotero();

    const confirmed = Services.prompt.confirm(
      Z?.getMainWindow(),
      getString('indexing-rebuildConfirmTitle'),
      getString('indexing-rebuildConfirmMsg')
    );

    if (!confirmed) return;

    // Resolve the scope and load the model before clearing any data.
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
    return `Compacted: ${beforeMB} MB -> ${afterMB} MB (saved ${savedMB} MB)`;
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
  private async onIndexSelected(): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }

    const Z = getZotero();
    if (!Z) return;

    const selectedItems = this.zoteroAPI.getSelectedItems();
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
  private async onIndexCollection(): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }

    const Z = getZotero();
    if (!Z) return;

    // Get the selected collections using ZoteroPane. Zotero 10 removed the
    // singular getter in favour of a plural one for multi-collection selection;
    // the old name still exists but throws, so feature-detect the new one and
    // fall back for Zotero 8/9, where only one collection can be selected.
    const ZoteroPane = Z.getActiveZoteroPane();
    const collections: any[] = typeof ZoteroPane?.getSelectedCollections === 'function'
      ? (ZoteroPane.getSelectedCollections() || [])
      : [ZoteroPane?.getSelectedCollection()].filter(Boolean);

    if (collections.length === 0) {
      this.showAlert(getString('indexing-selectCollection'));
      return;
    }

    const items = await collectCollectionItems(
      this.zoteroAPI,
      collections.map((c: any) => ({ libraryId: c.libraryID, collectionId: c.id })),
    );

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
   * 'user' = My Library only, 'all' = all libraries (user + groups).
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
   * Index all libraries (user + groups)
   */

  private async onIndexLibrary(rebuild = false): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }

    const Z = getZotero();
    if (!Z) return;

    const scope = this.getIndexScope();
    const userLibraryID = Z.Libraries.userLibraryID;

    let items: any[];
    let bulkScope: BulkScope;
    let scopeLabel: string;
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
    this.logger.info(`Found ${items.length} items to index`);

    const confirmed = Services.prompt.confirm(
      Z.getMainWindow(),
      getString('indexing-updateTitle'),
      getString('indexing-updateConfirmMsg', { scope: scopeLabel })
    );

    if (!confirmed) return;

    await this.indexItems(items, bulkScope, rebuild);
  }

  /**
   * Backfill note text into items that are already in the index.
   *
   * Update Library Index decides what to skip by presence, not by content, so
   * switching note indexing on leaves an already-indexed library exactly as it
   * was: the items whose notes are missing are precisely the ones that path
   * refuses to touch. This is the one bulk action that re-indexes items that
   * are already there, and it is limited to the items that can gain from it.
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
    const Z = getZotero();
    if (!Z) return;
    await this.ensureStoreReady();
    if (!this.vectorStore) return;

    const modelId = getActiveModelId();
    const count = await this.vectorStore.countIndexedItems(modelId);
    if (count === 0) {
      this.showAlert(getString('repair-none'));
      return;
    }
    const confirmed = Services.prompt.confirm(
      Z.getMainWindow(),
      getString('repair-title'),
      getString('repair-confirmMsg', { count, ...(await repairEstimateArgs(this.vectorStore, modelId, count)) })
    );
    if (!confirmed) return;
    await this.runRepairWithProgress(modelId);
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
        runRepair: () => this.runRepairWithProgress(getActiveModelId()),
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
  public async runRepairWithProgress(modelId: string, items?: any[]): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }
    return indexingEngine.run(() => this.repairItems(modelId, items));
  }

  private async repairItems(modelId: string, items?: any[]): Promise<void> {
    await this.ensureStoreReady();
    if (!this.vectorStore) return;
    const startedAt = Date.now();
    const progress = new StableProgressWindow({
      title: getString('repair-title'),
      cancelCallback: () => this.logger.info('Repair cancelled by user'),
    });
    try {
      progress.updateProgress(getString('repair-starting'), null);
      const { summary, completed } = await runIndexRepair({
        store: this.vectorStore, logger: this.logger, modelId, progress, items,
      }, invalidateItems);
      recordRepairDone(modelId, completed && !items);
      if (!completed) {
        if (progress.isCancelled()) {
          showQuickNotification(getString('repair-cancelled'), 'default', 3000);
        } else {
          progress.error(getString('repair-modelChanged'), false);
          setTimeout(() => progress.close(), 10000);
        }
        return;
      }

      const tick = 'chrome://zotero/skin/tick.png';
      progress.setHeadline(getString('repair-complete'));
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
        progress.addLine(getString('repair-summaryRetry', { retry: summary.retryLater }), 'chrome://zotero/skin/cross.png');
      }
      progress.addLine(getString('indexing-completeDuration', { duration: formatDuration(Date.now() - startedAt) }), tick);
      progress.complete(getString('repair-complete'), true);
    } catch (error: any) {
      const message = error?.message || String(error);
      this.logger.error(`Repair failed: ${message}`);
      if (error?.stack) Zotero.debug(error.stack);
      progress.error(getString('repair-failed', { error: message }), false);
      setTimeout(() => progress.close(), 10000);
      this.showAlert(getString('repair-failed', { error: message }));
    }
  }


  /**
   * Remove selected items from the ZotSeek index
   */
  private async onRemoveFromIndex(): Promise<void> {
    const Z = getZotero();
    if (!Z) return;

    const ZoteroPane = Z.getActiveZoteroPane();
    const selectedItems = ZoteroPane?.getSelectedItems() || [];

    if (selectedItems.length === 0) {
      showQuickNotification(getString('indexing-noItemsSelected'), 'default');
      return;
    }

    try {
      await this.ensureStoreReady();
      if (!this.vectorStore) return;

      const regular = selectedItems.filter((item: any) => item.isRegularItem());
      await indexingEngine.removeItems(this.vectorStore, regular.map((item: any) => item.id));
      const removed = regular.length;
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
   * Index items for semantic search
   * Uses the configurable indexing mode (abstract, fulltext, or hybrid)
   *
   * Implements checkpoint/incremental saving:
   * - Skips already-indexed items (allows resuming after crash)
   * - Saves embeddings in batches of ~10 items (prevents total loss on crash)
   * - Memory efficient (only one batch in memory at a time)
   *
   * @param scope - Optional scope marker used to persist "this bulk run is in
   *                progress" so the next startup can offer to resume it after
   *                a crash or sleep. Pass undefined for one-off runs.
   */
  private async indexItems(items: any[], scope?: BulkScope, rebuild = false): Promise<void> {
    if (this.indexing) {
      this.showAlert(getString('indexing-alreadyInProgress'));
      return;
    }
    return indexingEngine.run(() => runBulkIndex({
      ...this.indexingContext,
      alert: message => this.showAlert(message),
    }, items, scope, rebuild));
  }

  private async indexItemsSilent(items: any[]): Promise<void> {
    return indexingEngine.auto(items, current => runAutoIndex(this.indexingContext, current));
  }

  /**
   * Find papers similar to selected item
   */
  private async onFindSimilar(): Promise<void> {
    this.logger.info('Find Similar Documents triggered');

    const Z = getZotero();
    if (!Z) return;

    const selectedItems = this.zoteroAPI.getSelectedItems();
    if (selectedItems.length === 0) {
      this.showAlert('Please select an item first.');
      return;
    }

    const item = selectedItems[0];
    const title = itemTitle(item);
    this.logger.info(`Finding papers similar to: ${title}`);
    this.logger.info(`Item ID: ${item.id}, Key: ${item.key}, Type: ${typeof item.id}`);

    try {
      // Ensure store is ready
      await this.ensureStoreReady();

      // Check if item is indexed
      this.logger.debug(`Checking if item ${item.id} is indexed...`);
      const isIndexed = await this.vectorStore!.isIndexed(item.id);
      this.logger.debug(`isIndexed result: ${isIndexed}`);

      if (!isIndexed) {
        // Use Services.prompt for Zotero 8 compatibility
        const indexNow = Services.prompt.confirm(
          Z.getMainWindow(),
          'ZotSeek - Item Not Indexed',
          `"${title}" is not indexed yet.\n\nWould you like to index it now?`
        );

        if (indexNow) {
          await this.indexItems([item]);
        } else {
          return;
        }
      }

      // Open the similar documents dialog
      similarDocumentsWrapper.open(item);

    } catch (error) {
      this.logger.error(`Find similar failed: ${error}`);
      this.showAlert(`Search failed: ${error}`);
    }
  }

  /**
   * Display search results in a dialog
   */
  private showSearchResults(queryTitle: string, results: SearchResult[]): void {
    const Z = getZotero();
    const win = Z?.getMainWindow();
    if (!win) return;

    const resultText = results.map((r, i) =>
      `${i + 1}. [${Math.round(r.similarity * 100)}%] ${r.title}`
    ).join('\n');

    win.alert(
      `Similar to: "${queryTitle}"\n\n` +
      `Found ${results.length} similar papers:\n\n` +
      resultText +
      '\n\n(Click on items in the list to navigate)'
    );

    // Select first result in Zotero (itemId is resolved per-session and may
    // be missing if the local item was deleted; skip in that case).
    if (results.length > 0 && results[0].itemId !== undefined) {
      this.zoteroAPI.selectItem(results[0].itemId);
    }
  }

  /**
   * Show progress (placeholder - will be replaced with proper UI)
   */
  private showProgress(message: string, current: number, total: number): void {
    this.logger.info(`Progress: ${message} (${current}/${total})`);
    // TODO: Show actual progress bar UI
  }

  /**
   * Show alert dialog using proper Zotero/Mozilla prompt service
   */
  private showAlert(message: string, title = 'ZotSeek'): void {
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

  async onShutdown(): Promise<void> {
    await this.lifecycle.stop();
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

    const progressWin = new (Z.ProgressWindow as any)({ closeOnClick: true });
    progressWin.changeHeadline('[ZotSeek] Indexing for new model...');
    const itemRow = new progressWin.ItemProgress(
      'chrome://zotero/skin/spinner-16px.png',
      'Looking up items...'
    );
    progressWin.show();

    try {
      await this.ensureStoreReady();

      // A model indexed from nothing by this version needs no repair pass.
      const startedEmpty = (await this.vectorStore!.countIndexedItems(activeModelId)) === 0;

      const { missing, targets: zoteroItems } = await indexingEngine.missingCoverage(this.vectorStore!, activeModelId);
      if (missing === 0) {
        try { itemRow.setIcon('chrome://zotero/skin/tick.png'); } catch { /* ignore */ }
        itemRow.setText('All items already covered by this model.');
        progressWin.startCloseTimer(3000);
        return;
      }

      if (zoteroItems.length === 0) {
        try { itemRow.setIcon('chrome://zotero/skin/tick.png'); } catch { /* ignore */ }
        itemRow.setText('No eligible items to index.');
        progressWin.startCloseTimer(3000);
        return;
      }

      itemRow.setText(`Loading model for ${zoteroItems.length} items...`);
      const { recorded: totalItemsIndexed, chunks: totalChunksIndexed, failed: totalFailedChunks } =
        await indexingEngine.process(this.vectorStore!, this.logger, zoteroItems, activeModelId, {
          kind: 'model', mode: getIndexingMode(Z),
          onStart: batch => itemRow.setText(`Extracting batch ${batch.number}/${batch.total}...`),
          onEmbedding: (batch, count) => itemRow.setText(`Embedding batch ${batch.number}/${batch.total} (${count} chunks)...`),
          onSaving: batch => itemRow.setText(`Saving batch ${batch.number}/${batch.total}...`),
        }, invalidateItems);
      this.logger.info(`reindexForActiveModel: indexed ${totalItemsIndexed} items (${totalChunksIndexed} chunks, ${totalFailedChunks} failed) for model ${activeModelId}`);
      if (startedEmpty && totalFailedChunks === 0 && totalItemsIndexed === missing) recordRepairDone(activeModelId, true);
      try { itemRow.setIcon('chrome://zotero/skin/tick.png'); } catch { /* ignore */ }
      itemRow.setText(totalFailedChunks > 0
        ? `${totalChunksIndexed} chunks indexed (${totalFailedChunks} failed)`
        : `${totalChunksIndexed} chunks indexed`);
      progressWin.startCloseTimer(4000);

    } catch (error: any) {
      this.logger.error(`reindexForActiveModel failed: ${error?.message || error}`);
      try { itemRow.setIcon('chrome://zotero/skin/cross.png'); } catch { /* ignore */ }
      itemRow.setText(`Error: ${error?.message || 'unknown'}`);
      progressWin.startCloseTimer(4000);
    }
  }

  // Public API for other plugins/scripts
  public api = {
    ...searchService,
    indexItems: (items: any[]) => this.indexItems(items),
    getStats: () => this.vectorStore?.getStats() ?? Promise.resolve({ totalPapers: 0, indexedPapers: 0, modelId: 'none', lastIndexed: null, storageUsedBytes: 0 }),
    compactDatabase: () => this.compactDatabase(),
    getReclaimableBytes: () => this.vectorStore?.getReclaimableBytes?.() ?? Promise.resolve(0),
    isReady: () => this.initialized && embeddingPipeline.isReady(),
    reindexForActiveModel: () => this.reindexForActiveModel(),
  };
}

// Create plugin instance
const addon = new ZotSeekPlugin();

// Attach to Zotero global (like BetterNotes does)
const Z = getZotero();
if (Z) {
  Z.ZotSeek = addon;
  // Exposed for runtime diagnostics/testing via execute_js
  Z.ZotSeek.StableProgressWindow = StableProgressWindow;
  Z.ZotSeek._runIndexRepair = (ctx: RepairContext) =>
    indexingEngine.run(() => runIndexRepair(ctx, invalidateItems));
  Z.ZotSeek._maybeOfferRepair = maybeOfferRepair;
}

// Also expose on _globalThis for bootstrap access
if (typeof _globalThis !== 'undefined') {
  _globalThis.addon = addon;
}
