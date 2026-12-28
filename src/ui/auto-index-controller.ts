import { indexingEngine } from '../core/indexing-engine';
import { getActiveModelId } from '../core/model-registry';
import { getIndexingMode } from '../utils/chunker';
import { getString } from '../utils/locale';
import { getZotero } from '../utils/zotero-helper';
import type { IndexingContext, IndexingResult } from './indexing-context';

function showProgress(Z: any, items: any[]) {
  const progressWin = new (Z.ProgressWindow as any)({ closeOnClick: true });
  progressWin.changeHeadline(getString('indexing-progressTitle'));

  // Get truncated title for display (max 35 chars)
  const firstTitle = items[0]?.getField?.('title') || 'item';
  const truncTitle = firstTitle.length > 35 ? firstTitle.substring(0, 32) + '...' : firstTitle;
  const displayText = items.length === 1 ? truncTitle : `${items.length} items`;

  const itemRow = new progressWin.ItemProgress(
    'chrome://zotero/skin/spinner-16px.png',
    getString('indexing-progressItem', { title: displayText })
  );
  progressWin.show();
  return { progressWin, itemRow };
}

function showResult(progressWin: any, itemRow: any, stats: IndexingResult, count: number): void {
  const autoTruncatedCount = stats.truncated.length;
  const noContent = stats.skipped === count;
  const unchanged = stats.guarded > 0 && stats.guarded + stats.skipped === count;
  try { itemRow.setIcon(noContent ? 'chrome://zotero/skin/cross.png' : 'chrome://zotero/skin/tick.png'); } catch { /* optional */ }
  if (noContent) itemRow.setText(getString('indexing-noContent'));
  else if (unchanged) itemRow.setText(getString('indexing-alreadyUpToDate'));
  else itemRow.setText(stats.failed > 0
    ? getString('indexing-chunksIndexedWithFailed', { count: stats.chunks, failed: stats.failed })
    : getString('indexing-chunksIndexed', { count: stats.chunks }));
  if (autoTruncatedCount > 0) {
    // Append a partial-content warning so the user sees it before the window auto-closes
    try {
      const warnRow = new progressWin.ItemProgress(
        'chrome://zotero/skin/cross.png',
        getString('indexing-completeTruncated', { count: autoTruncatedCount })
      );
      warnRow.setProgress(100);
    } catch { /* ignore — progress row API can vary across Zotero versions */ }
    progressWin.startCloseTimer(8000);
  } else {
    progressWin.startCloseTimer(3000);
  }
}

/** Automatic work is queued and serialized by indexingEngine.auto. */
export async function runAutoIndex(ctx: IndexingContext, items: any[]): Promise<void> {
  const Z = getZotero();
  const modelId = getActiveModelId();
  ctx.logger.info(`Auto-indexing ${items.length} items...`);
  const { progressWin, itemRow } = showProgress(Z, items);
  try {
    const store = await ctx.ready();
    const indexingMode = getIndexingMode(Z);

    const { targets: filteredItems } = await indexingEngine.select(store, items, 'auto');
    if (filteredItems.length === 0) {
      ctx.logger.info('All queued items were removed or excluded');
      try { itemRow.setIcon('chrome://zotero/skin/tick.png'); } catch { /* ignore */ }
      itemRow.setText(getString('indexing-allExcluded'));
      progressWin.startCloseTimer(3000);
      return;
    }

    const stats = await indexingEngine.process(store, ctx.logger, filteredItems, modelId, {
      kind: 'auto',
      mode: indexingMode,
      onStart: () => itemRow.setText(getString('indexing-extracting')),
      onProgress: (_, current, total) => itemRow.setText(getString('indexing-embedding', { current, total })),
      onSaving: () => itemRow.setText(getString('indexing-saving')),
    }, ctx.invalidate);
    showResult(progressWin, itemRow, stats, filteredItems.length);
  } catch (error: any) {
    ctx.logger.error(`Auto-indexing failed: ${error?.message || error}`);
    // Show error in progress window - use try-catch for setIcon
    const errMsg = error?.message || 'Unknown error';
    try { itemRow.setIcon('chrome://zotero/skin/cross.png'); } catch { /* ignore */ }
    itemRow.setText(`✗ Error: ${errMsg}`);
    progressWin.startCloseTimer(4000);
  }
}
