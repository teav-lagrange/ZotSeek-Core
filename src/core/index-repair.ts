import { freezeRequest, ReductionDeclined, type FrozenRequest } from './indexing-v34';
import { waitForLibraryItems } from '../utils/library-items';
import { indexingEngine } from './indexing-engine';
import { rememberScope } from './indexing-resume';
import type { IVectorStore } from './storage-factory';
import { getActiveModelId } from './model-registry';
import { localItemIDFromIdentity, localLibraryIDFromKey } from './identity-resolver';
import { canRunRepair, emptyRepairSummary, type RepairSummary } from './index-integrity';
import { getString } from '../utils/locale';
import type { StableProgressWindow } from '../utils/stable-progress';

declare const Zotero: any;

export interface RepairContext {
  store: IVectorStore;
  logger: { info(...a: any[]): void; warn(...a: any[]): void; debug(...a: any[]): void };
  modelId: string;
  /** Candidates; null entries count as vanished. Omitted: every indexed item. */
  items?: any[];
  progress?: StableProgressWindow;
  request?: FrozenRequest;
}

/** Thrown from progress callbacks to stop a repair; never escapes runIndexRepair. */
class RepairStopped extends Error {}

/** Repair checks every requested source, even on an exact fingerprint match. */
export async function runIndexRepair(
  ctx: RepairContext, invalidate: (ids: number[]) => void, engine = indexingEngine,
): Promise<{ summary: RepairSummary; completed: boolean; scopeComplete: boolean; cancelled?: boolean }> {
  const { store, logger, modelId, progress } = ctx;
  const summary = emptyRepairSummary();
  const scope = { complete: !ctx.items };
  if (!canRunRepair(modelId, getActiveModelId())) {
    logger.warn(`Repair for ${modelId} not started: the active model is ${getActiveModelId()}`);
    return { summary, completed: false, scopeComplete: false };
  }

  const request = ctx.request ?? freezeRequest(modelId);
  let items: any[];
  if (ctx.items) {
    items = ctx.items;
    await waitForLibraryItems(items.map(item => item?.libraryID));
  } else {
    const identities = await store.listIndexedIdentities(modelId, true, scope);
    await waitForLibraryItems(identities.map(id => localLibraryIDFromKey(id.libraryKey)));
    items = identities.map((identity) => {
      const id = localItemIDFromIdentity(identity);
      return id != null ? Zotero.Items.get(id) || null : null;
    });
  }

  engine.checkRunning();
  const clearMarker = rememberScope(ctx.items ? undefined : { type: 'repair', modelId }, items.length, logger);

  const checkpoint = async () => {
    engine.checkRunning();
    if (progress) {
      await progress.waitIfPaused();
      if (progress.isCancelled()) throw new RepairStopped('Cancelled by user');
    }
    if (!canRunRepair(modelId, getActiveModelId())) {
      throw new RepairStopped(`the active model changed to ${getActiveModelId()}`);
    }
  };

  try {
    const { targets, removed } = await engine.select(store, items, 'model', checkpoint);
    summary.skippedMissing = removed;
    const result = await engine.process(store, logger, targets, modelId, {
      kind: 'repair', request, checkpoint,
      onExtract(batch, row) {
        summary.checked++;
        progress?.updateProgressWithETA(
          getString('repair-checking', { current: batch.start + row.current, total: targets.length }),
          batch.start + row.current, targets.length,
        );
      },
      onSaving(_, embedded) {
        summary.chunksReused += embedded.reused;
        summary.chunksEmbedded += embedded.embeddings.size - embedded.reused;
      },
      onCommit(_, commit) {
        summary.retryLater += commit.retries;
        summary.repaired += commit.repaired;
        summary.untouched += commit.recordedItemIds.length - commit.repaired;
        summary.reasons['content-changed'] += commit.changed;
        summary.reasons['chunk-count-differs'] += commit.differentCount;
      },
    }, invalidate);
    summary.skippedMissing += result.removed;
    summary.keptUnreachable = result.retainedPdfs + result.retainedSnapshots;
    if (result.removed || removed || result.deferred || summary.retryLater) scope.complete = false;
  } catch (e: any) {
    if (e instanceof RepairStopped || e instanceof ReductionDeclined) {
      logger.info(`Repair stopped: ${e.message}`);
      // An explicit stop is the user's choice (or a model switch): no resume prompt.
      clearMarker();
      return { summary, completed: false, scopeComplete: false, cancelled: e instanceof ReductionDeclined };
    }
    // Anything else leaves the marker, so the next start can offer to resume.
    throw e;
  }

  clearMarker();
  logger.info(
    `Repair of ${modelId}: ${summary.checked} checked, ${summary.repaired} repaired ` +
    `(${JSON.stringify(summary.reasons)}), ${summary.untouched} untouched, ` +
    `${summary.chunksEmbedded} embedded, ${summary.chunksReused} reused, ` +
    `${summary.skippedMissing} missing, ${summary.skippedUnreadable} unreadable, ` +
    `${summary.keptUnreachable} kept (document unavailable), ${summary.retryLater} to retry`
  );
  return { summary, completed: true, scopeComplete: scope.complete };
}
