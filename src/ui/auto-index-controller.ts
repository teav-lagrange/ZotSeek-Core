import { waitForLibraryItems } from '../utils/library-items';
import { indexingEngine } from '../core/indexing-engine';
import { getActiveModelId } from '../core/model-registry';
import { freezeRequest } from '../core/indexing-v34';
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

type AutoCounts = { indexed: number; partial: number; unchanged: number; skipped: number; failed: number };

function showResult(progressWin: any, itemRow: any, stats: IndexingResult, count: number, totals: AutoCounts): void {
  new progressWin.ItemProgress('document', getString('indexing-autoResult', totals));
  const warnings = extractionWarnings(stats);
  if (stats.truncated.length) {
    warnings.push(getString('indexing-completeTruncated', { count: stats.truncated.length }));
  }
  const unchanged = stats.unchanged === count;
  if (stats.deferred) warnings.push(getString('indexing-reductionDeferred', { count: stats.deferred }));
  if (!stats.chunks && !stats.recorded && !unchanged && !stats.failed && !warnings.length) {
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
  } else if (!stats.chunks && warnings.length) {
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
export async function runAutoIndex(ctx: IndexingContext, items: any[], engine = indexingEngine): Promise<void> {
  const Z = getZotero();
  const modelId = getActiveModelId();
  const request = freezeRequest(modelId);
  ctx.logger.info(`Auto-indexing ${items.length} items...`);
  await waitForLibraryItems(items.map(item => item?.libraryID));
  if (engine.stopped) return;
  const { progressWin, itemRow } = showProgress(Z, items);
  activeWindow = progressWin;
  const committed = new Map<number, boolean>();
  const savedCounts = () => {
    const indexed = [...committed.values()].filter(complete => complete).length;
    return { indexed, partial: committed.size - indexed };
  };
  const logResult = ({ indexed, partial, unchanged, skipped, failed }: AutoCounts) => {
    ctx.logger.info(`Auto-indexing finished (${modelId}): ${indexed} indexed, ${partial} partial, ${unchanged} unchanged, ${skipped} skipped, ${failed} failed`);
  };
  try {
    const store = await ctx.ready();

    const { targets: filteredItems, removed, excluded } = await engine.select(store, items, 'auto');
    if (filteredItems.length === 0) {
      logResult({ ...savedCounts(), unchanged: 0, skipped: removed + excluded, failed: 0 });
      itemRow.setProgress(100);
      itemRow.setText(removed > 0 && !excluded
        ? getString('indexing-skippedRemoved', { count: removed })
        : getString('indexing-allExcluded'));
      progressWin.startCloseTimer(3000);
      return;
    }

    const stats = await engine.process(store, ctx.logger, filteredItems, modelId, {
      kind: 'auto',
      request,
      onStart: () => itemRow.setText(getString('indexing-extracting')),
      onProgress: (_, current, total) => itemRow.setText(getString('indexing-embedding', { current, total })),
      onSaving: () => itemRow.setText(getString('indexing-saving')),
      onCommit: (_, write) => {
        for (const id of write.recordedItemIds) committed.set(id, true);
        for (const id of write.partialItemIds) committed.set(id, false);
      },
    }, ctx.invalidate);
    if (engine.stopped) return;
    const totals = { ...savedCounts(), unchanged: stats.unchanged, skipped: removed + excluded + stats.skipped + stats.removed + stats.deferred,
      failed: filteredItems.length - committed.size - stats.unchanged - stats.skipped - stats.removed - stats.deferred };
    logResult(totals);
    showResult(progressWin, itemRow, stats, filteredItems.length, totals);
  } catch (error: any) {
    if (engine.stopped) return;
    ctx.logger.error(`Auto-indexing failed: ${error?.message || error}`);
    const counts = savedCounts();
    ctx.logger.info(`Auto-indexing interrupted (${modelId}): ${counts.indexed} indexed, ${counts.partial} partial`);
    new progressWin.ItemProgress('document', getString('indexing-autoInterrupted', counts));
    itemRow.setError();
    itemRow.setText(getString('action-error', { error: error?.message || String(error) }));
    progressWin.startCloseTimer(4000);
  } finally {
    if (activeWindow === progressWin) activeWindow = undefined;
  }
}
