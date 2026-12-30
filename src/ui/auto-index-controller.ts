import { waitForLibraryItems } from '../utils/library-items';
import { indexingEngine } from '../core/indexing-engine';
import { getActiveModelId } from '../core/model-registry';
import { getIndexingMode } from '../utils/chunker';
import { getString } from '../utils/locale';
import { getZotero } from '../utils/zotero-helper';
import { extractionWarnings, type IndexingContext, type IndexingResult } from './indexing-context';

// The single writer owns at most one active native progress window.
let activeWindow: { close(): void } | undefined;

export function closeAutoIndexProgress(): void {
  const win = activeWindow;
  activeWindow = undefined;
  win?.close();
}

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
  const warnings = extractionWarnings(stats);
  if (stats.truncated.length) {
    warnings.push(getString('indexing-completeTruncated', { count: stats.truncated.length }));
  }
  const unchanged = stats.unchanged === count;
  if (!stats.chunks && !unchanged && !stats.failed && !warnings.length) {
    warnings.push(getString('indexing-noContent'));
  }
  const needsAttention = warnings.length > 0 || stats.failed > 0;
  if (needsAttention) itemRow.setError();
  else {
    itemRow.setItemTypeAndIcon('document', 'tick');
    itemRow.setProgress(100);
  }
  if (stats.failed) {
    itemRow.setText(getString('indexing-chunksIndexedWithFailed', { count: stats.chunks, failed: stats.failed }));
  } else if (unchanged) {
    itemRow.setText(getString('indexing-alreadyUpToDate'));
  } else if (!stats.chunks) {
    itemRow.setText(warnings.shift());
  } else {
    itemRow.setText(getString('indexing-chunksIndexed', { count: stats.chunks }));
  }
  for (const warning of warnings) {
    const row = new progressWin.ItemProgress('document', warning);
    row.setError();
  }
  progressWin.startCloseTimer(needsAttention ? 8000 : 3000);
}

/** Automatic work is queued and serialized by indexingEngine.auto. */
export async function runAutoIndex(ctx: IndexingContext, items: any[]): Promise<void> {
  const Z = getZotero();
  const modelId = getActiveModelId();
  ctx.logger.info(`Auto-indexing ${items.length} items...`);
  await waitForLibraryItems(items.map(item => item?.libraryID));
  if (indexingEngine.stopped) return;
  const { progressWin, itemRow } = showProgress(Z, items);
  activeWindow = progressWin;
  try {
    const store = await ctx.ready();
    const indexingMode = getIndexingMode(Z);

    const { targets: filteredItems, removed, excluded } = await indexingEngine.select(store, items, 'auto');
    if (filteredItems.length === 0) {
      ctx.logger.info('All queued items were removed or excluded');
      itemRow.setProgress(100);
      itemRow.setText(removed > 0 && !excluded
        ? getString('indexing-skippedRemoved', { count: removed })
        : getString('indexing-allExcluded'));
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
    if (!indexingEngine.stopped) showResult(progressWin, itemRow, stats, filteredItems.length);
  } catch (error: any) {
    if (indexingEngine.stopped) return;
    ctx.logger.error(`Auto-indexing failed: ${error?.message || error}`);
    const errMsg = error?.message || 'Unknown error';
    itemRow.setError();
    itemRow.setText(`✗ Error: ${errMsg}`);
    progressWin.startCloseTimer(4000);
  } finally {
    if (activeWindow === progressWin) activeWindow = undefined;
  }
}
