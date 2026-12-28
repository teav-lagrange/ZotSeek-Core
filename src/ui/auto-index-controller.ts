import { waitForLibraryItems } from '../utils/library-items';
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
    'document',
    getString('indexing-progressItem', { title: displayText })
  );
  progressWin.show();
  return { progressWin, itemRow };
}

function showResult(progressWin: any, itemRow: any, stats: IndexingResult, count: number): void {
  const autoTruncatedCount = stats.truncated.length;
  const noContent = stats.skipped === count;
  const unchanged = stats.guarded > 0 && stats.guarded + stats.skipped === count;
  if (noContent || stats.failed) itemRow.setError();
  else {
    itemRow.setItemTypeAndIcon('document', 'tick');
    itemRow.setProgress(100);
  }
  if (noContent) itemRow.setText(getString('indexing-noContent'));
  else if (unchanged) itemRow.setText(getString('indexing-alreadyUpToDate'));
  else itemRow.setText(stats.failed > 0
    ? getString('indexing-chunksIndexedWithFailed', { count: stats.chunks, failed: stats.failed })
    : getString('indexing-chunksIndexed', { count: stats.chunks }));
  if (autoTruncatedCount > 0) {
    // Append a partial-content warning so the user sees it before the window auto-closes
    const warnRow = new progressWin.ItemProgress(
      'document', getString('indexing-completeTruncated', { count: autoTruncatedCount })
    );
    warnRow.setError();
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
  await waitForLibraryItems(items.map(item => item?.libraryID));
  const { progressWin, itemRow } = showProgress(Z, items);
  try {
    const store = await ctx.ready();
    const indexingMode = getIndexingMode(Z);

    const { targets: filteredItems } = await indexingEngine.select(store, items, 'auto');
    if (filteredItems.length === 0) {
      ctx.logger.info('All queued items were removed or excluded');
      itemRow.setProgress(100);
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
    const errMsg = error?.message || 'Unknown error';
    itemRow.setError();
    itemRow.setText(`✗ Error: ${errMsg}`);
    progressWin.startCloseTimer(4000);
  }
}
