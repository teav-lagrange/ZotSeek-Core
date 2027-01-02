/** Index status, confirmation prompts and maintenance commands for one pane. */
import { getIndexingMode } from '../core/index-settings';
import { getZotero } from '../utils/zotero-helper';
import { getString } from '../utils/locale';
import { getVectorStore } from '../core/storage-factory';
import { indexingEngine } from '../core/indexing-engine';
import type { Logger } from '../utils/logger';
import type { PreferenceEvents } from './preferences-events';

declare const Services: any;

function showStat(doc: Document, id: string, value: string | null): void {
  const label = doc.getElementById(id + '-label');
  const field = doc.getElementById(id);
  const display = value ? 'block' : 'none';
  if (label) label.style.display = display;
  if (field) {
    field.style.display = display;
    field.textContent = value || '';
  }
}

// Preserve the English labels in getStats() and localize both sides of the comparison here.
function displayMode(mode: string): string {
  switch (mode) {
    case 'Abstract Only':
    case 'abstract': return getString('pref-abstractOnly');
    case 'Full Paper':
    case 'full': return getString('pref-fullPaper');
    default: return mode;
  }
}

export function modeMismatch(indexed: string | null, count: number, current: string): boolean {
  const full = indexed === 'Full Paper' || indexed === 'full' || indexed === getString('pref-fullPaper');
  const abstract = indexed === 'Abstract Only' || indexed === 'abstract' || indexed === getString('pref-abstractOnly');
  return count > 0 && ((full && current === 'abstract') || (abstract && current === 'full'));
}

function showModeWarning(doc: Document, indexed: string | null, count: number, mode: string): void {
  const warning = doc.getElementById('zotseek-indexmode-warning');
  if (!warning) return;
  const current = displayMode(mode);
  warning.style.display = 'none';
  if (!indexed || !modeMismatch(indexed, count, mode)) return;
  warning.style.display = 'block';
  const description = doc.getElementById('zotseek-warning-description');
  if (description) description.textContent = getString('pref-indexModeMismatchDesc', {
    indexedMode: displayMode(indexed), currentMode: current,
  });
}

export class MaintenancePreferences {
  constructor(private readonly window: Window, private readonly logger: Pick<Logger, 'info' | 'debug' | 'error' | 'warn'>) {}

  bind(events: PreferenceEvents): void {
    const command = (key: string, action: () => void) =>
      events.on(this.window.document.getElementById('zotseek-' + key), 'command', action);
    command('refresh-stats', () => this.loadStatsAndCheckMismatch());
    command('clear-index', () => this.clearIndex());
    command('rebuild-index', () => this.rebuildIndex());
    command('update-index', () => this.updateIndex());
    command('compact-db', () => this.compactDatabase());
    command('purge-orphans-btn', () => this.purgeOrphans());
  }

  /**
   * Load database health stats (orphan count) and update the label.
   */
  async loadHealthStats(): Promise<void> {
    const doc = this.window.document;
    const Z = getZotero();
    if (!Z) return;

    try {
      const count = await getVectorStore().countOrphans();
      const label = doc.getElementById('zotseek-orphan-count');
      if (label) {
        label.setAttribute('data-l10n-args', JSON.stringify({ count }));
        // Fallback text for environments where Fluent doesn't translate immediately.
        label.textContent = getString('pref-healthOrphans', { count });
      }
      this.logger.debug(`Health stats loaded: ${count} orphans`);
    } catch (e: any) {
      this.logger.error(`loadHealthStats failed: ${e?.message || e}`);
    }
  }

  /**
   * Purge all orphan embeddings after user confirmation.
   */
  private async purgeOrphans(): Promise<void> {
    const Z = getZotero();
    if (!Z) return;

    try {
      const confirmed = Services.prompt.confirm(
        this.window,
        'ZotSeek',
        getString('pref-healthPurgeConfirmMsg')
      );
      if (!confirmed) return;

      const before = await indexingEngine.purgeOrphans(getVectorStore());
      this.logger.info(`Purged ${before} orphan entries`);

      // Refresh stats: orphan count and overall index stats (chunks/storage).
      await this.loadHealthStats();
      await this.loadStatsAndCheckMismatch();

      const pw = new Z.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline(getString('pref-healthPurgeDoneTitle'));
      pw.addDescription(getString('pref-healthPurgeDoneMsg', { count: before }));
      pw.show();
      pw.startCloseTimer(4000);
    } catch (e: any) {
      this.logger.error(`purgeOrphans failed: ${e?.message || e}`);
      const pw = new Z.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline(getString('pref-healthPurgeFailedTitle'));
      pw.addDescription(e?.message || String(e));
      pw.show();
      pw.startCloseTimer(4000);
    }
  }

  /**
   * Load statistics and check for indexing mode mismatch
   */
  async loadStatsAndCheckMismatch(): Promise<void> {
    const doc = this.window.document;
    const Z = getZotero();
    if (!Z?.ZotSeek) return;

    const setText = (id: string, value: string) => {
      const el = doc.getElementById(id);
      if (el) el.textContent = value;
    };

    setText('zotseek-stat-papers', '...');

    try {
      const stats = await Z.ZotSeek.getStats();

      setText('zotseek-stat-scope', stats.scopeComplete === false ? getString('pref-incompleteScope') : '');
      // Update all statistics
      setText('zotseek-stat-papers', stats.indexedPapers.toLocaleString());
      setText('zotseek-stat-chunks', stats.totalChunks.toLocaleString());
      setText('zotseek-stat-storage', stats.storageSize);
      setText('zotseek-stat-dbpath', stats.databasePath || '-');
      setText('zotseek-stat-model-line', getString('pref-modelLine', { model: stats.modelId }));
      setText('zotseek-stat-avg-line', getString('pref-avgLine', { avg: stats.avgChunksPerPaper }));
      setText('zotseek-stat-lastindexed-line', getString('pref-lastIndexedLine', { date: stats.lastIndexed }));

      showStat(doc, 'zotseek-stat-duration', stats.lastIndexDuration);
      const indexedMode = stats.indexedWithMode ? displayMode(stats.indexedWithMode) : null;
      showStat(doc, 'zotseek-stat-indexedmode', indexedMode);
      showModeWarning(doc, stats.indexedWithMode ?? null, stats.indexedPapers,
        getIndexingMode(Z));

      this.logger.debug('Stats loaded successfully');
    } catch (error) {
      setText('zotseek-stat-papers', 'Error');
      this.logger.error(`Failed to load stats: ${error}`);
    }
  }

  /**
   * Clear the index
   */
  private async clearIndex(): Promise<void> {
    const Z = getZotero();
    if (Z?.ZotSeek) {
      await Z.ZotSeek.clearIndex();
      // Refresh stats after clearing
      await this.loadStatsAndCheckMismatch();
    }
  }

  /**
   * Rebuild the index
   */
  private async rebuildIndex(): Promise<void> {
    const Z = getZotero();
    if (Z?.ZotSeek) {
      await Z.ZotSeek.rebuildIndex();
      // Stats will be refreshed after rebuild completes
    }
  }

  /**
   * Update the index
   */
  private updateIndex(): void {
    const Z = getZotero();
    if (Z?.ZotSeek) {
      Z.ZotSeek.indexLibrary();
      // Stats will be refreshed after indexing completes
    }
  }

  /**
   * Compact the database to reclaim space
   */
  async compactDatabase(): Promise<void> {
    const Z = (this.window as any).Zotero;
    if (!Z?.ZotSeek?.api?.compactDatabase) return;

    try {
      const result = await Z.ZotSeek.api.compactDatabase();
      // Show success as a brief progress window
      const pw = new Z.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline(getString('pref-compacted'));
      pw.addDescription(result);
      pw.show();
      pw.startCloseTimer(4000);
      // Refresh stats to show new size and clear the "reclaim X MB" hint
      await this.loadStatsAndCheckMismatch();
      await this.loadCompactionInfo();
    } catch (e: any) {
      const pw = new Z.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline(getString('pref-compactionFailed'));
      pw.addDescription(e?.message || String(e));
      pw.show();
      pw.startCloseTimer(4000);
    }
  }

  /**
   * Update the Compact Database button label with the current reclaimable
   * space, so users can see when compaction is worthwhile without clicking.
   * SQLite leaves freed pages inside the file after DROP/DELETE — those
   * pages accumulate after migrations and orphan purges, then go away on
   * VACUUM.
   */
  async loadCompactionInfo(): Promise<void> {
    const Z = (this.window as any).Zotero;
    const btn = this.window.document.getElementById('zotseek-compact-db') as any;
    if (!btn) return;
    const api = Z?.ZotSeek?.api;
    let bytes = 0;
    try {
      bytes = Number(await api?.getReclaimableBytes?.());
    } catch (e: any) {
      this.logger.warn(`loadCompactionInfo failed: ${e?.message || e}`);
    }
    const mib = bytes / (1024 * 1024);
    if (!Number.isFinite(mib) || mib < 10) {
      btn.removeAttribute('data-l10n-args');
      btn.setAttribute('data-l10n-id', 'zotseek-pref-compactDatabase');
      return;
    }
    const gib = mib >= 1024;
    const size = gib ? Math.round(mib / 1024 * 10) / 10 : Math.round(mib);
    btn.setAttribute('data-l10n-args', JSON.stringify({ size }));
    btn.setAttribute('data-l10n-id', gib ? 'zotseek-pref-reclaimGiB' : 'zotseek-pref-reclaimMiB');
  }
}
