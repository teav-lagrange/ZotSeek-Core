/** Own the active preferences pane and coordinate its independent sections. */
import { getZotero } from '../utils/zotero-helper';
import { PreferenceEvents, initPrefsGroupSearchSync } from './preferences-events';
import { bindModelMenu, refreshModelPreferences } from './model-preferences';
import { initServerSection } from './server-preferences';
import { IndexPreferences } from './index-preferences';
import { MaintenancePreferences } from './maintenance-preferences';

const logger = {
  info: (msg: string) => getZotero()?.debug(`[ZotSeek] [Preferences] ${msg}`),
  warn: (msg: string) => getZotero()?.debug(`[ZotSeek] [WARN] [Preferences] ${msg}`),
  error: (msg: string) => getZotero()?.debug(`[ZotSeek] [ERROR] [Preferences] ${msg}`),
  debug: (msg: string) => getZotero()?.debug(`[ZotSeek] [DEBUG] [Preferences] ${msg}`),
};

class PreferencesManager {
  private pane?: { events: PreferenceEvents; index: IndexPreferences; maintenance: MaintenancePreferences };

  async init(window: Window): Promise<void> {
    this.destroy();
    const doc = window.document;
    const index = new IndexPreferences(doc, logger);
    const maintenance = new MaintenancePreferences(window, logger);
    const events = new PreferenceEvents();
    this.pane = { events, index, maintenance };
    logger.info('Initializing preference pane');
    try {
      (window as any).MozXULElement?.insertFTLIfNeeded('zotseek.ftl');
      index.init();
      await refreshModelPreferences(doc);
      if (this.pane?.events !== events) return;
      initServerSection(doc, events);
      initPrefsGroupSearchSync(doc, events);
      bindModelMenu(doc, events);
      index.bind(events, () => maintenance.loadStatsAndCheckMismatch());
      maintenance.bind(events);
      await maintenance.loadStatsAndCheckMismatch();
      if (this.pane?.events !== events) return;
      await maintenance.loadHealthStats();
      if (this.pane?.events !== events) return;
      await maintenance.loadCompactionInfo();
      logger.info('Preference pane initialized successfully');
    } catch (error) {
      logger.error(`Failed to initialize preferences: ${error}`);
    }
  }

  updateModeCards(): void { this.pane?.index.updateModeCards(); }
  async loadStatsAndCheckMismatch(): Promise<void> { await this.pane?.maintenance.loadStatsAndCheckMismatch(); }
  async loadHealthStats(): Promise<void> { await this.pane?.maintenance.loadHealthStats(); }
  async loadCompactionInfo(): Promise<void> { await this.pane?.maintenance.loadCompactionInfo(); }
  async compactDatabase(): Promise<void> { await this.pane?.maintenance.compactDatabase(); }

  destroy(): void {
    if (!this.pane) return;
    this.pane.events.destroy();
    this.pane = undefined;
    logger.info('Preference pane destroyed');
  }
}

export const preferencesManager = new PreferencesManager();
