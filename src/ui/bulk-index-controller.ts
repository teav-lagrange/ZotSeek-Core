import { indexingEngine, type IndexingEngine, type IndexingOptions } from '../core/indexing-engine';
import { rememberScope, type BulkScope } from '../core/indexing-resume';
import { formatDuration } from '../core/index-statistics';
import { getActiveModelId } from '../core/model-registry';
import type { IVectorStore } from '../core/storage-factory';
import { freezeRequest, ReductionDeclined, type FrozenRequest } from '../core/indexing-v34';
import { getString } from '../utils/locale';
import { StableProgressWindow, showQuickNotification } from '../utils/stable-progress';
import { countFilters, operationParents } from '../core/index-counts';
import { identityFromItem } from '../core/identity-resolver';
import { extractionWarnings, progressCounts, type IndexingContext, type IndexingResult } from './indexing-context';

export type BulkIndexOutcome =
  | { status: 'empty' | 'busy' | 'cancelled' | 'unchanged' | 'skipped' }
  | { status: 'completed' | 'partial'; recorded: number; chunks: number; failedChunks: number;
      failedExtractions: number; retainedPdfs?: number; retainedSnapshots?: number };

class IndexingCancelled extends Error {}

const tick = 'success';

function failureLabel(item: any, title: string) {
  const id = identityFromItem(item);
  return id ? title + ' (' + id.libraryKey + '/' + id.itemKey + ')' : title;
}

function progressOptions(
  progressWindow: StableProgressWindow, count: number, kind: 'bulk' | 'backfill',
  request: FrozenRequest, checkpoint: () => Promise<void>,
): IndexingOptions {
  return {
    kind, request, checkpoint,
    onStart: batch => progressWindow.setHeadline(getString('indexing-batchExtracting', {
      current: batch.number, total: batch.total,
    })),
    onExtract: (batch, progress) => {
      if (progressWindow.isCancelled()) throw new IndexingCancelled('Cancelled by user');
      if (progress.status === 'error') {
        const label = failureLabel(batch.items[progress.current - 1], progress.currentTitle);
        progressWindow.addLine(getString('indexing-extractionFailed', { count: 1, items: label }));
        return;
      }
      progressWindow.updateProgressWithETA(
        getString('indexing-batchItem', { current: batch.number, total: batch.total, title: progress.currentTitle }),
        batch.start + progress.current, count
      );
    },
    onEmbedding: batch => progressWindow.setHeadline(getString('indexing-batchEmbedding', {
      current: batch.number, total: batch.total,
    })),
    onProgress: (batch, processed, total) => progressWindow.updateProgressWithETA(
      getString('indexing-batchEmbeddingChunks', { current: batch.number, total: batch.total }),
      batch.start + Math.floor((processed / Math.max(total, 1)) * batch.items.length),
      count
    ),
    onSaving: (batch, embedded) => {
      if (embedded.failedChunks) {
        const affected = batch.items.filter(item => embedded.failedItemIds.has(item.id));
        progressWindow.addCheckpointLine(getString('indexing-chunksFailed', {
          count: embedded.failedChunks,
          items: affected.slice(0, 5).map(item => failureLabel(item, item.getDisplayTitle?.() ?? '')).join(', '),
        }));
      }
      progressWindow.setHeadline(getString('indexing-batchSaving', { current: batch.number, total: batch.total }));
    },
    onCommit: (batch, write) => progressWindow.addCheckpointLine(getString('indexing-checkpoint', {
      current: batch.number, total: batch.total, items: write.recordedItemIds.length, chunks: write.chunkCount,
    })),
  };
}

function showSummary(
  progressWindow: StableProgressWindow, logger: IndexingContext['logger'], result: IndexingResult,
  indexDurationMs: number, counts?: string,
): void {
  const {
    recorded: totalItemsIndexed, chunks: totalChunksIndexed, truncated: truncatedTitles, failedTitles,
  } = result;
  const totalItemsFailed = failedTitles.length;
  const totalItemsTruncated = truncatedTitles.length;
  const durationFormatted = formatDuration(indexDurationMs);

  // Partial writes can add passages without completing a single item.
  progressWindow.setHeadline(getString('indexing-complete'));
  progressWindow.addLine(getString('indexing-completeNew', { count: totalItemsIndexed }));
  progressWindow.addLine(getString('indexing-completeChunks', { count: totalChunksIndexed }));
  progressWindow.addLine(getString('indexing-completeDuration', { duration: durationFormatted }));

  if (result.unchanged) {
    progressWindow.addLine(getString('indexing-completeUnchanged', { count: result.unchanged }), tick);
  }
  if (counts) progressWindow.addLine(counts);
  const warnings = extractionWarnings(result);
  for (const warning of warnings) progressWindow.addLine(warning, 'warning');
  if (totalItemsFailed > 0) {
    // Repeat to the debug log so the list survives the auto-close
    logger.warn(
      `Indexing summary: ${totalItemsFailed} items could not be extracted. ` +
      `Affected (first 5): ${failedTitles.slice(0, 5).join(' | ')}`
    );
  }

  if (totalItemsTruncated > 0) {
    // Show a prominent warning so users notice partial indexing
    progressWindow.addLine(
      getString('indexing-completeTruncated', { count: totalItemsTruncated }),
      'warning'
    );
    // Repeat to debug log so the warning survives the auto-close
    logger.warn(
      `Indexing summary: ${totalItemsTruncated} of ${totalItemsIndexed} items hit the Max Chunks per Paper limit. ` +
      `Affected (first 5): ${truncatedTitles.slice(0, 5).join(' | ')}`
    );
  }

  if (result.failed) {
    progressWindow.complete(getString('indexing-chunksIndexedWithFailed', {
      count: totalChunksIndexed, failed: result.failed,
    }), false);
  } else if (warnings.length || totalItemsTruncated) {
    progressWindow.complete(getString('indexing-completeWarnings'), false);
  } else {
    progressWindow.complete(getString(result.recorded || result.chunks ? 'indexing-completeSuccess' : 'indexing-nothingToIndex'));
  }
}

async function selectItems(
  engine: IndexingEngine, store: IVectorStore, items: any[], kind: 'bulk' | 'backfill' | 'rebuild',
  progressWindow: StableProgressWindow, logger: IndexingContext['logger'], checkpoint: () => Promise<void>,
) {
  progressWindow.setHeadline(getString('indexing-checking'));
  const { targets: itemsToIndex, excluded: skippedExcluded, removed, unchanged } =
    await engine.select(store, items, kind, checkpoint);
  if (removed > 0) {
    progressWindow.addLine(getString('indexing-skippedRemoved', { count: removed }), tick);
  }
  if (skippedExcluded > 0) {
    logger.info(`Skipped ${skippedExcluded} tag-excluded items`);
    progressWindow.addLine(getString('indexing-skippedExcluded', { count: skippedExcluded }), tick);
  }
  if (unchanged > 0) {
    logger.info(`Skipped ${unchanged} unchanged items`);
    progressWindow.addLine(getString('indexing-skippedIndexed', { count: unchanged }), tick);
  }
  return { itemsToIndex, unchanged };
}

async function processBulk(
  ctx: IndexingContext, engine: IndexingEngine, progressWindow: StableProgressWindow, items: any[],
  request: FrozenRequest, kind: 'bulk' | 'backfill', rebuild: boolean, start: number, scope?: BulkScope,
): Promise<BulkIndexOutcome> {
  const { logger } = ctx;
  const checkpoint = async () => {
    await progressWindow.waitIfPaused();
    engine.checkRunning();
    if (progressWindow.isCancelled()) throw new IndexingCancelled('Cancelled by user');
  };
  const { modelId } = request;
  const filters = countFilters(scope);
  progressWindow.updateProgress(getString('indexing-initStorage'), null);
  const store = await ctx.ready();
  // Include tagged parents and deduplicate overlapping collections, even if the
  // writer is about to skip them. Keep the original population until the end.
  const population = store.getRequestStatus && operationParents(items, scope);
  const recount = async () => {
    if (!population) return;
    const library = scope?.type === 'all-libraries' || population.libraries?.has('user');
    return (await progressCounts(store, request, population, filters, logger, !library)).text;
  };
  const { mode } = request;
  logger.info(`Indexing mode: ${mode}`);
  progressWindow.addLine(getString('indexing-mode', { mode: getString(mode === 'full' ? 'pref-fullPaper' : 'pref-abstractOnly') }));
  const { itemsToIndex, unchanged } = await selectItems(
    engine, store, items, rebuild ? 'rebuild' : kind, progressWindow, logger, checkpoint,
  );
  if (itemsToIndex.length === 0) {
    const counts = await recount();
    if (counts) progressWindow.addLine(counts);
    progressWindow.complete(getString(unchanged ? 'indexing-nothingToIndex' : 'indexing-allExcluded'));
    return { status: unchanged ? 'unchanged' : 'skipped' };
  }

  progressWindow.updateProgress(getString('indexing-loadingModel'), null);
  await engine.prepareBulk(store, modelId, checkpoint, rebuild);
  if (rebuild) {
    ctx.invalidate();
    progressWindow.addLine(getString('indexing-existingCleared'), tick);
  }
  progressWindow.addLine(getString('indexing-modelLoaded'), tick);

  const options = progressOptions(progressWindow, itemsToIndex.length, kind, request, checkpoint);
  const result = await engine.process(store, logger, itemsToIndex, modelId, options, ctx.invalidate);
  const elapsed = Date.now() - start;
  // Preserve the last duration when no coverage or passages were committed.
  if (result.recorded || result.chunks) {
    await store.setMetadata('lastIndexDurationMs', String(elapsed));
  }
  logger.info(`Indexing completed in ${elapsed}ms`);
  showSummary(progressWindow, logger, result, elapsed, await recount());
  const failedExtractions = result.failedTitles.length + result.retainedPdfs + result.retainedSnapshots;
  const partial = result.failed > 0 || failedExtractions > 0;
  if (!partial && !result.recorded && !result.chunks) {
    return { status: result.unchanged && !result.skipped ? 'unchanged' : 'skipped' };
  }
  return {
    status: partial ? 'partial' : 'completed',
    recorded: result.recorded, chunks: result.chunks,
    failedChunks: result.failed, failedExtractions,
    ...(result.retainedPdfs ? { retainedPdfs: result.retainedPdfs } : {}),
    ...(result.retainedSnapshots ? { retainedSnapshots: result.retainedSnapshots } : {}),
  };
}

/** Both the public API and interactive actions use the same writer. Refusals
 * are ordinary outcomes. Infrastructure failures reject with the original error. */
export async function runBulkIndex(
  ctx: IndexingContext, items: any[], scope?: BulkScope, rebuild = false, engine = indexingEngine,
  request = freezeRequest(getActiveModelId()),
): Promise<BulkIndexOutcome> {
  if (!items.length) return { status: 'empty' };
  if (engine.busy) return { status: 'busy' };
  return engine.run(() => runAdmitted(ctx, engine, items.slice(), scope, rebuild, request));
}

// A native confirmation can pump the event loop. Reserve the writer before
// resolving scope, but do not change the resume marker until the user accepts.
export function runLibraryIndex(
  ctx: IndexingContext, resolve: () => Promise<{ items: any[]; scope: BulkScope } | undefined>,
  rebuild: boolean, engine = indexingEngine,
): Promise<BulkIndexOutcome> {
  if (engine.busy) return Promise.resolve({ status: 'busy' });
  return engine.run<BulkIndexOutcome>(async () => {
    const request = freezeRequest(getActiveModelId());
    const plan = await resolve();
    engine.checkRunning();
    if (!plan) return { status: 'cancelled' };
    if (!plan.items.length) return { status: 'empty' };
    return runAdmitted(ctx, engine, plan.items.slice(), plan.scope, rebuild, request);
  });
}

async function runAdmitted(
  ctx: IndexingContext, engine: IndexingEngine, items: any[], scope: BulkScope | undefined, rebuild: boolean,
  request: FrozenRequest,
): Promise<BulkIndexOutcome> {
  const { logger } = ctx;
  const kind = scope?.type === 'notes-backfill' ? 'backfill' : 'bulk';
  if (kind === 'backfill' && !request.includeChildNotes) return { status: 'cancelled' };
  const finishScope = rememberScope(scope, items.length, logger);
  const start = Date.now();
  const progressWindow = new StableProgressWindow({
    title: getString('indexing-title'),
    cancelCallback: () => logger.info('Indexing cancelled by user'),
  });
  try {
    const outcome = await processBulk(ctx, engine, progressWindow, items, request, kind, rebuild, start, scope);
    engine.checkRunning();
    finishScope();
    return outcome;
  } catch (error: any) {
    // Closing a window during teardown must leave the resume marker intact.
    if (engine.stopped) throw error;
    if (error instanceof IndexingCancelled || error instanceof ReductionDeclined) {
      if (error instanceof ReductionDeclined) progressWindow.close();
      logger.info('Indexing cancelled by user');
      showQuickNotification(getString('indexing-cancelled'), 'default', 3000);
      finishScope();
      return { status: 'cancelled' };
    }
    logger.error(`Indexing failed: ${error}`);
    const message = getString('indexing-failed', { error: error?.message || String(error) });
    progressWindow.error(message, true);
    throw error;
  }
}
