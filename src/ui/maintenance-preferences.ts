/** Index status, confirmation prompts and maintenance commands for one pane. */
import { getZotero } from '../utils/zotero-helper';
import { getString } from '../utils/locale';
import { getActiveModelId } from '../core/model-registry';
import { libraryCounts, type IndexCounts } from '../core/index-counts';
import { describeCounts, formatCounts, searchAvailability } from './index-counts';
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

export class MaintenancePreferences {
  private revision = 0;
  private closed = false;
  private counts?: IndexCounts;
  private reading?: Promise<void>;

  constructor(
    private readonly window: Window,
    private readonly logger: Pick<Logger, 'info' | 'debug' | 'error' | 'warn'>,
    private readonly count = libraryCounts,
  ) {}

  destroy(): void {
    this.closed = true;
    this.counts = undefined;
  }

  private current(revision: number): boolean {
    return !this.closed && revision === this.revision && !this.window.closed;
  }

  bind(events: PreferenceEvents): void {
    const command = (key: string, action: () => void) =>
      events.on(this.window.document.getElementById('zotseek-' + key), 'command', action);
    command('refresh-stats', () => this.loadStats());
    command('clear-index', () => this.clearIndex());
    command('rebuild-index', () => this.rebuildIndex());
    command('update-index', () => this.updateIndex());
    command('compact-db', () => this.compactDatabase());
    events.on(this.window.document.getElementById('zotseek-model-fill'), 'click', () => this.fillModel());
  }

  /** Reuse one population for the status panel, model button and switch prompt. */
  async loadStats(promptModel?: string): Promise<void> {
    if (this.closed || !getZotero()?.ZotSeek) return;
    // A successful model switch already requested a read on writer release.
    // Reuse it for the prompt. Any other refresh supersedes the earlier one.
    if (!promptModel || !this.reading) {
      const revision = ++this.revision;
      this.reading = Promise.all([this.loadStorage(revision), this.loadCounts(revision)]).then(() => {
        if (this.current(revision)) this.reading = undefined;
      });
    }
    const revision = this.revision;
    await this.reading;
    const counts = this.counts;
    if (!this.current(revision) || !counts?.remaining || counts.modelId !== promptModel ||
        counts.modelId !== getActiveModelId()) return;
    const message = formatCounts(counts) + '\n\n' + getString('model-fillPrompt', { count: counts.remaining });
    if (Services.prompt.confirm(null, getString('model-fill'), message) && this.current(revision)) {
      await this.fillModel();
    }
  }

  private renderCounts(counts?: IndexCounts): void {
    this.counts = counts;
    const doc = this.window.document;
    const text = (id: string, value: string) => {
      const el = doc.getElementById('zotseek-' + id);
      if (el) el.textContent = value;
    };
    for (const key of ['total', 'searchable', 'covered', 'pending'] as const) {
      text('count-' + key, counts ? counts[key].toLocaleString() : '–');
    }
    text('count-request', counts ? describeCounts(counts) : '');
    text('count-ready', counts ? searchAvailability(counts) : getString('indexing-loading'));
    const warning = counts && !counts.scopeComplete ? getString('pref-incompleteScope') : '';
    text('count-scope', warning);
    const button = doc.getElementById('zotseek-model-fill') as HTMLButtonElement | null;
    if (!button) return;
    const remaining = counts?.remaining ?? 0;
    const help = remaining ? getString('model-coverage') : counts?.scopeComplete ? getString('model-noWork') : '';
    text('model-work', [warning, help].filter(Boolean).join(' '));
    button.hidden = !remaining;
    button.disabled = !remaining || !!getZotero()?.ZotSeek?.indexing;
    button.textContent = remaining ? getString('model-left', { count: remaining }) : '';
  }

  private async loadCounts(revision: number): Promise<void> {
    const doc = this.window.document;
    if (!doc.getElementById('zotseek-count-total')) return;
    this.renderCounts();
    try {
      const counts = await this.count();
      if (!this.current(revision) || counts.modelId !== getActiveModelId()) return;
      this.renderCounts(counts);
    } catch (error) {
      if (!this.current(revision)) return;
      const status = doc.getElementById('zotseek-count-ready');
      if (status) status.textContent = getString('counts-unavailable');
      this.logger.warn(`Could not count library items: ${error}`);
    }
  }

  private async fillModel(): Promise<void> {
    const counts = this.counts;
    const zs = getZotero()?.ZotSeek;
    if (!counts?.remaining || counts.modelId !== getActiveModelId()) return;
    const button = this.window.document.getElementById('zotseek-model-fill') as HTMLButtonElement | null;
    if (!button || button.disabled) return;
    if (zs?.indexing || !zs?.api?.reindexForActiveModel) {
      Services.prompt.alert(null, 'ZotSeek', getString(zs?.indexing ? 'indexing-alreadyInProgress' : 'model-startFailed'));
      return;
    }
    const revision = this.revision;
    button.disabled = true;
    button.textContent = getString('model-busy');
    try {
      await zs.api.reindexForActiveModel();
    } catch (error) {
      this.logger.warn(`Could not complete the model: ${error}`);
    } finally {
      // Writer completion normally starts a fresh read. A refused start may not.
      if (this.current(revision)) await this.loadStats();
    }
  }

  private async loadStorage(revision: number): Promise<void> {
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
      if (!this.current(revision)) return;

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
      this.logger.debug('Stats loaded successfully');
    } catch (error) {
      if (!this.current(revision)) return;
      setText('zotseek-stat-papers', '–');
      setText('zotseek-stat-scope', getString('pref-incompleteScope'));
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
      // The writer refreshes storage. Also clear the reclaimable space hint.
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
    if (this.closed || this.window.closed) return;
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
