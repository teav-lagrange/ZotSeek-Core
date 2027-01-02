import { closeProgressWindows } from './utils/stable-progress';
/** Startup and shutdown ordering for one plugin instance. */
import { getZotero } from './utils/zotero-helper';
import type { Logger } from './utils/logger';
import type { IVectorStore } from './core/storage-factory';
import { DEFAULT_EXCLUDE_TAG, DEFAULT_MODE, NUMBER_SETTINGS } from './core/index-settings';
import { indexingEngine } from './core/indexing-engine';
import { autoIndexManager } from './core/auto-index-manager';
import { isSearchInProgress } from './core/search-activity';
import { showLifecycleNotice } from './ui/lifecycle-notices';
import { closeAutoIndexProgress } from './ui/auto-index-controller';
import { toolbarButton } from './ui/toolbar-button';
import { itemTreeIndexColumn } from './ui/item-tree-column';
import { preferencesManager } from './ui/preferences';
import { isMainWindowReady, type PerWindowUI } from './ui/per-window-ui';
import { initServerManager, shutdownServerManager } from './server/server-manager';
import { registerModelsResourceSubstitution, verifyModelsResourceSubstitution } from './core/model-download';
/**
 * Don't bother compacting zotseek-core-v34.sqlite on idle below this much reclaimable
 * space. Mirrors the threshold the preferences button label uses.
 */
const IDLE_COMPACT_MIN_BYTES = 10 * 1024 * 1024;

export interface PluginInfo {
  id: string;
  version: string;
  rootURI: string;
}

type Shutdown = { indexClosed?: Promise<void> };

interface Services {
  info(): PluginInfo | null;
  logger: Pick<Logger, 'info' | 'debug' | 'warn' | 'error'>;
  windowUI: PerWindowUI<any>;
  registerMenus(): () => void;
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
  private removeMenus?: () => void;
  private active = false;
  private stopping?: Promise<Shutdown>;
  private idleRegistered = false;
  private readonly logger: Services['logger'];

  constructor(
    private readonly services: Services,
    private readonly engine = indexingEngine,
    private readonly closeTimeoutMs = 5000,
  ) {
    this.logger = services.logger;
  }

  async start(): Promise<void> {
    const Z = getZotero();
    if (!Z) {
      this.logger.error('Zotero not available');
      return;
    }

    if (this.active || this.stopping) return;
    this.active = true;
    await Z.uiReadyPromise;
    if (!this.active) return;

    // Log startup with timestamp
    this.logger.info('=== ZotSeek Starting ===');
    this.logger.info(`Version: ${this.services.info()?.version || 'unknown'}`);
    this.logger.info(`Time: ${new Date().toISOString()}`);
    this.initDefaultPreferences();
    try {
      await this.services.initializeCore();
    } catch (error) {
      if (!this.active) return;
      this.logger.error(`Failed to initialize core modules: ${error}`);
    }
    if (!this.active) return;
    this.services.registerCleanup();
    this.services.registerPreferences();
    this.registerModels();
    initServerManager();
    await this.startWindowUI(Z);
    if (!this.active) return;
    this.services.startAutoIndex();
    void this.resumeBeforeRepair();
    this.registerIdleCompaction();
    await this.registerColumn();
    if (!this.active) return;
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
    this.removeMenus = this.services.registerMenus();
    this.services.windowUI.start(Z.getMainWindows().filter(isMainWindowReady));
    this.logger.info('Window UI set up');

    // Register reader toolbar button
    await toolbarButton.startReader();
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
      if (!this.active) return;
      this.services.repairFailed(`failed: ${e?.message || e}`);
      this.logger.debug(`Repair offer failed: ${e?.message || e}`);
    }
  }

  private async registerColumn(): Promise<void> {
    try {
      const store = await this.services.ready();
      if (!this.active) return;
      await itemTreeIndexColumn.register(store);
      if (!this.active) return;
      this.logger.info('Item-tree index-status column registered');
    } catch (e: any) {
      this.logger.warn(`Could not register item-tree column: ${e?.message || e}`);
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
      'zotseek.minSimilarityPercent': NUMBER_SETTINGS.minSimilarityPercent.initial,  // 30% = 0.3
      'zotseek.topK': NUMBER_SETTINGS.topK.initial,
      'zotseek.autoIndex': false,
      'zotseek.autoIndexDelay': 10,   // Seconds to wait after last item before auto-indexing
      'zotseek.indexingMode': DEFAULT_MODE,
      'zotseek.maxTokens': NUMBER_SETTINGS.maxTokens.initial,       // Firefox 140+ handles larger chunks efficiently
      'zotseek.maxChunksPerPaper': NUMBER_SETTINGS.maxChunksPerPaper.initial,
      'zotseek.excludeBooks': true,        // Exclude books from search/indexing by default
      'zotseek.excludeTag': DEFAULT_EXCLUDE_TAG,
      'zotseek.indexStatusColumn.firstShown': false, // First-run flag for index-status column
      'zotseek.mcpServer.enabled': false, // Opt-in local MCP/REST endpoints for AI agents
      'zotseek.embeddingModel': 'nomic-embed-text-v1.5',
      'zotseek.indexScope': 'user', // 'user' (My Library) or 'all' (all libraries)
      'zotseek.serverModels': '[]', // JSON array of server-backed model entries (issue #42)
      'zotseek.autoCompact': true, // Reclaim space in zotseek-core-v34.sqlite during Zotero's idle maintenance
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

  /** The callback becomes inert when the plugin stops. */
  private registerIdleCompaction(): void {
    if (this.idleRegistered) return;
    const Z = getZotero();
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
    if (this.engine.busy) {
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
    if (!this.active) return;
    if (reclaimable < IDLE_COMPACT_MIN_BYTES) {
      this.logger.debug(`Idle compaction skipped: only ${reclaimable} bytes reclaimable`);
      return;
    }

    this.logger.info(`Idle compaction starting (${reclaimable} bytes reclaimable)`);
    const { beforeBytes, afterBytes } = await this.engine.compact(store);
    this.logger.info(`Idle compaction done: ${beforeBytes} -> ${afterBytes} bytes`);
  }

  /** Gecko waits for every private Sqlite.sys.mjs connection. Start draining
   * on quit-application-granted, before the APP_SHUTDOWN fallback. */
  onAppQuit(): Promise<void> {
    this.active = false;
    this.engine.shutdown();
    const closing = this.services.store()?.shutdown() ?? Promise.resolve();
    closing.catch(error => this.logger.warn('Index close failed on quit: ' + error));
    closeProgressWindows('shutdown');
    return closing;
  }

  stop(): Promise<Shutdown> {
    this.active = false;
    return this.stopping ??= this.teardown();
  }

  private async teardown(): Promise<Shutdown> {
    this.logger.info('Shutting down plugin');
    // Seal both entry points before yielding or closing progress windows.
    this.engine.shutdown();
    const closing = this.services.store()?.shutdown();
    // Zotero may already have torn down a window or observer. Keep the
    // remaining cleanup independent, including removal of the local routes.
    const warn = (error: unknown) => this.logger.warn(`Plugin cleanup failed: ${error}`);
    for (const release of [
      () => this.services.unregisterCleanup(),
      () => autoIndexManager.stop(),
      shutdownServerManager,
      () => preferencesManager.destroy(),
      () => closeProgressWindows('shutdown'),
      closeAutoIndexProgress,
      () => this.services.windowUI.stop(),
      this.removeMenus,
      () => toolbarButton.stop(),
    ]) {
      try { release?.(); } catch (error) { warn(error); }
    }
    this.removeMenus = undefined;
    const unregistering = itemTreeIndexColumn.unregister().catch(warn);
    if (!closing) {
      await unregistering;
      return {};
    }

    // Return the close operation independently of the bounded UI teardown.
    // Bootstrap owns the rejection and guards any later startup or uninstall.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([closing.catch(() => {}), new Promise<void>(resolve => {
        timer = setTimeout(() => {
          this.logger.warn(`Index shutdown still pending after ${this.closeTimeoutMs} ms`);
          showLifecycleNotice('waiting');
          resolve();
        }, this.closeTimeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
    }
    await unregistering;
    return { indexClosed: closing };
  }
}
