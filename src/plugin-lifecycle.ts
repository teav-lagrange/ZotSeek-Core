/** Startup and shutdown ordering for one plugin instance. */
import { getZotero } from './utils/zotero-helper';
import type { Logger } from './utils/logger';
import type { IVectorStore } from './core/storage-factory';
import { indexingEngine } from './core/indexing-engine';
import { autoIndexManager } from './core/auto-index-manager';
import { isSearchInProgress } from './core/search-activity';
import { toolbarButton } from './ui/toolbar-button';
import { itemTreeIndexColumn } from './ui/item-tree-column';
import { preferencesManager } from './ui/preferences';
import { isMainWindowReady, type PerWindowUI } from './ui/per-window-ui';
import { initServerManager, shutdownServerManager } from './server/server-manager';
import { registerModelsResourceSubstitution, verifyModelsResourceSubstitution } from './core/model-download';
// Self-test harness (mounted only when extensions.zotseek.devMode = true)
import { selfTest as zotseekSelfTest } from './dev/self-test';

/**
 * Don't bother compacting zotseek.sqlite on idle below this much reclaimable
 * space. Mirrors the threshold the preferences button label uses.
 */
const IDLE_COMPACT_MIN_BYTES = 10 * 1024 * 1024;

export interface PluginInfo {
  id: string;
  version: string;
  rootURI: string;
}

interface Services {
  info(): PluginInfo | null;
  logger: Pick<Logger, 'info' | 'debug' | 'warn' | 'error'>;
  windowUI: PerWindowUI<any>;
  store(): IVectorStore | null;
  ready(): Promise<IVectorStore>;
  initializeCore(): Promise<void>;
  registerCleanup(): void;
  unregisterCleanup(): void;
  registerPreferences(): void;
  startAutoIndex(): void;
  resume(): Promise<void>;
  offerRepair(): Promise<void>;
  repairFailed(message: string): void;
}

export class PluginLifecycle {
  private active = false;
  private idleRegistered = false;
  private readonly logger: Services['logger'];

  constructor(private readonly services: Services) {
    this.logger = services.logger;
  }

  async start(): Promise<void> {
    const Z = getZotero();
    if (!Z) {
      this.logger.error('Zotero not available');
      return;
    }

    // Wait for UI to be ready
    await Z.uiReadyPromise;

    // Log startup with timestamp
    this.logger.info('=== ZotSeek Starting ===');
    this.logger.info(`Version: ${this.services.info()?.version || 'unknown'}`);
    this.logger.info(`Time: ${new Date().toISOString()}`);
    this.active = true;
    this.initDefaultPreferences();
    try {
      await this.services.initializeCore();
    } catch (error) {
      this.logger.error(`Failed to initialize core modules: ${error}`);
    }
    this.services.registerCleanup();
    this.services.registerPreferences();
    this.registerModels();
    initServerManager();
    await this.startWindowUI(Z);
    this.services.startAutoIndex();
    void this.resumeBeforeRepair();
    this.registerIdleCompaction();
    await this.registerColumn();
    this.mountSelfTest(Z);
    this.logger.info('=== Plugin Started Successfully ===');
    this.logInstallOrigin();
  }

  private registerModels(): void {
    try {
      registerModelsResourceSubstitution();
      const reason = verifyModelsResourceSubstitution();
      if (reason !== null) {
        // Not fatal: the bundled model resolves over chrome:// and still works.
        // But every downloaded model is unloadable until this is fixed, so say
        // so at error level rather than leaving it to a later, opaque failure.
        this.logger.error(`models resource substitution is not usable (${reason}); downloaded models will not load`);
      }
    } catch (e: any) {
      this.logger.error(`models resource substitution failed: ${e?.message || e}; downloaded models will not load`);
    }
  }

  private async startWindowUI(Z: any): Promise<void> {
    toolbarButton.registerToolsMenu();
    this.services.windowUI.start(Z.getMainWindows().filter(isMainWindowReady));
    this.logger.info('Window UI set up');

    // Register reader toolbar button
    await toolbarButton.registerReaderToolbar();
    this.logger.info('Reader toolbar button registered');

    // Register reader text selection context menu ("Find Related Papers")
    await toolbarButton.registerReaderContextMenu();
    this.logger.info('Reader context menu registered');
  }

  /** Resume takes priority. A prompt or a failed resume must not block startup. */
  private async resumeBeforeRepair(): Promise<void> {
    try {
      await this.services.resume();
    } catch (e: any) {
      this.logger.debug(`checkAndOfferResume failed: ${e?.message || e}`);
    }
    if (!this.active) return;
    try {
      await this.services.offerRepair();
    } catch (e: any) {
      this.services.repairFailed(`failed: ${e?.message || e}`);
      this.logger.debug(`Repair offer failed: ${e?.message || e}`);
    }
  }

  private async registerColumn(): Promise<void> {
    try {
      const store = await this.services.ready();
      await itemTreeIndexColumn.register(store);
      this.logger.info('Item-tree index-status column registered');
    } catch (e: any) {
      this.logger.warn(`Could not register item-tree column: ${e?.message || e}`);
    }
  }

  private mountSelfTest(Z: any): void {
    try {
      const devMode = Z.Prefs.get('zotseek.devMode', true) === true;
      if (devMode) {
        Z.ZotSeek = Z.ZotSeek || {};
        Z.ZotSeek._selfTest = zotseekSelfTest;

        // Turn on debug capture too. Zotero.debug() output is discarded unless
        // both of these are set, so without it the harness runs but its logs --
        // and any swallowed exception it was meant to surface -- are lost.
        try {
          Z.Debug.init(true);
          Z.Debug.setStore(true);
        } catch (e: any) {
          this.logger.debug(`Could not enable debug capture: ${e?.message || e}`);
        }

        this.logger.info('Self-test harness mounted (devMode=true, debug capture on)');
      }
    } catch (e: any) {
      this.logger.warn(`Self-test harness failed to mount: ${e?.message || e}`);
    }
  }

  /**
   * Initialize default preferences if not already set
   * Note: Zotero prefs only support string, int, bool - not float
   */
  private initDefaultPreferences(): void {
    const Z = getZotero();
    if (!Z) return;

    // Store minSimilarity as int (30 = 0.3, divide by 100 when reading)
    // Using nomic-embed-text-v1.5 with 8192 token context window
    const defaults: { [key: string]: any } = {
      'zotseek.minSimilarityPercent': 30,  // 30% = 0.3
      'zotseek.topK': 20,
      'zotseek.autoIndex': false,
      'zotseek.autoIndexDelay': 10,   // Seconds to wait after last item before auto-indexing
      'zotseek.indexingMode': 'full',  // 'abstract' or 'full' - full paper mode is default for better search quality
      'zotseek.maxTokens': 2000,       // Firefox 140+ handles larger chunks efficiently
      'zotseek.maxChunksPerPaper': 100,
      'zotseek.excludeBooks': true,        // Exclude books from search/indexing by default
      'zotseek.excludeTag': 'zotseek-exclude', // Tag name to exclude items from indexing
      'zotseek.indexStatusColumn.firstShown': false, // First-run flag for index-status column
      'zotseek.mcpServer.enabled': false, // Opt-in local MCP/REST endpoints for AI agents
      'zotseek.embeddingModel': 'nomic-embed-text-v1.5',
      'zotseek.indexScope': 'user', // 'user' (My Library) or 'all' (all libraries)
      'zotseek.serverModels': '[]', // JSON array of server-backed model entries (issue #42)
      'zotseek.autoCompact': true, // Reclaim space in zotseek.sqlite during Zotero's idle maintenance (Zotero 10+)
      'zotseek.indexNotes': false,      // Index child note text with the parent item (issue #50)
      'zotseek.noteIndexDelay': 60,     // Quiet period in seconds before re-indexing after a note edit
      'zotseek.searchHistory': '[]',    // JSON array of the last 10 queries run in the search dialog, newest first
      // Experimental: run embeddings on the GPU via WebGPU (Zotero 11+ only).
      // Off by default: Firefox 153's WebGPU is 6-11x SLOWER than the WASM
      // path for this workload (measured on Apple Silicon; see issue #2).
      // The GPU path also needs fp16 weights (onnx/model_fp16.onnx), which
      // are not bundled.
      'zotseek.webgpu.enabled': false,
      'zotseek.simd.enabled': true, // Search scoring only. Unsupported runtimes use JavaScript.
    };

    for (const [key, defaultValue] of Object.entries(defaults)) {
      try {
        const currentValue = Z.Prefs.get(key, true);
        if (currentValue === undefined) {
          this.logger.info(`Setting default preference: ${key} = ${defaultValue}`);
          Z.Prefs.set(key, defaultValue, true);
        } else {
          this.logger.info(`Preference ${key} already set`);
        }
      } catch (e) {
        this.logger.warn(`Failed to set preference ${key}: ${e}`);
      }
    }
  }

  /**
   * Log where the plugin's code was actually loaded from.
   *
   * An installed XPI silently overrides a dev-mode proxy file, even when Zotero
   * is started with -purgecaches, so a rebuild appears to have no effect and
   * nothing in the UI says why. `rootURI` tells the two apart at a glance:
   *
   *   file:///.../zotseek/build/     proxy file, changes take effect
   *   jar:file:///...xpi!/           packaged XPI, the build directory is ignored
   *
   * Cheap enough to always emit; the alternative is remembering to ask
   * AddonManager by hand every time something looks stale.
   */
  private logInstallOrigin(): void {
    try {
      const rootURI = this.services.info()?.rootURI || '';
      const mode = rootURI.startsWith('jar:')
        ? 'packaged XPI (rebuilds of the build/ directory will NOT take effect)'
        : 'unpackaged directory (dev proxy file)';
      this.logger.info(`Loaded from ${mode}: ${rootURI || 'unknown'}`);
    } catch (e: any) {
      this.logger.debug(`Could not determine install origin: ${e?.message || e}`);
    }
  }

  /** Use the host idle hook where available. Older Zotero versions still support manual compaction. */
  private registerIdleCompaction(): void {
    if (this.idleRegistered) return;
    const Z = getZotero();
    if (typeof Z?.DB?.onIdle !== 'function') {
      this.logger.debug('Zotero.DB.onIdle unavailable; automatic compaction disabled');
      return;
    }

    Z.DB.onIdle(async () => {
      if (!this.active) return;
      try {
        await this.runIdleCompaction();
      } catch (e: any) {
        // Never let this escape into Zotero's maintenance loop.
        this.logger.error(`Idle compaction failed: ${e?.message || e}`);
      }
    });

    this.idleRegistered = true;
    this.logger.info('Registered Zotero.DB.onIdle hook for automatic compaction');
  }

  private async runIdleCompaction(): Promise<void> {
    const Z = getZotero();

    if (Z?.Prefs.get('zotseek.autoCompact', true) === false) return;
    if (indexingEngine.busy) {
      this.logger.debug('Idle compaction skipped: indexing in progress');
      return;
    }
    if (isSearchInProgress()) {
      // The idle observer needs 300s without user input, so a human searching
      // in the dialog cannot collide with this. An agent searching over the
      // MCP/REST server while the user is away from the machine can.
      this.logger.debug('Idle compaction skipped: search in progress');
      return;
    }
    const store = this.services.store();
    if (!store?.isReady?.()) return;

    const reclaimable = Number(await store.getReclaimableBytes?.()) || 0;
    if (reclaimable < IDLE_COMPACT_MIN_BYTES) {
      this.logger.debug(`Idle compaction skipped: only ${reclaimable} bytes reclaimable`);
      return;
    }

    this.logger.info(`Idle compaction starting (${reclaimable} bytes reclaimable)`);
    const { beforeBytes, afterBytes } = await indexingEngine.compact(store);
    this.logger.info(`Idle compaction done: ${beforeBytes} -> ${afterBytes} bytes`);
  }

  async stop(): Promise<void> {
    this.active = false;
    this.logger.info('Shutting down plugin');
    this.services.unregisterCleanup();
    autoIndexManager.stop();
    shutdownServerManager();
    preferencesManager.destroy();
    this.services.windowUI.stop();
    toolbarButton.unregisterToolsMenu();
    toolbarButton.unregisterReaderToolbar();
    await itemTreeIndexColumn.unregister();
    await this.services.store()?.close();
  }
}
