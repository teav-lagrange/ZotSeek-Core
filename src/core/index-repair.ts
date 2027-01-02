import { freezeRequest, ReductionDeclined, type FrozenRequest } from './indexing-v34';
import { waitForLibraryItems } from '../utils/library-items';
import { indexingEngine } from './indexing-engine';
import { rememberRepair } from './indexing-resume';
import type { IVectorStore } from './storage-factory';
import { getActiveModelId } from './model-registry';
import { identityFromItem, localLibraryIDFromKey, type StableIdentity } from './identity-resolver';
import { resolveItemAccess } from './item-access';
import { canRunRepair } from './index-integrity';
import { recordVerification, repairReport, type RepairReport } from './repair-diagnostics';
import { getString } from '../utils/locale';
import type { StableProgressWindow } from '../utils/stable-progress';

declare const Zotero: any;

export interface RepairContext {
  store: IVectorStore;
  logger: { info(...a: any[]): void; warn(...a: any[]): void; debug(...a: any[]): void };
  modelId: string;
  /** A missing selection means the whole model. An empty selection never does. */
  items?: any[];
  selection?: StableIdentity[];
  /** Pin candidates before showing the dialog. Recheck live access after it closes. */
  confirmed?: { ids: StableIdentity[]; complete: boolean };
  confirmReplacement?: () => boolean;
  progress?: StableProgressWindow;
  request?: FrozenRequest;
}

export function repairSelection(items: any[]): StableIdentity[] {
  return items.filter(item => item?.isRegularItem?.() && !item.deleted)
    .map(identityFromItem).filter((id): id is StableIdentity => !!id);
}

class RepairStopped extends Error {
  constructor(readonly reason: 'cancelled' | 'model' | 'notes') { super(reason); }
}

/** Repair checks every requested source, even on an exact fingerprint match. */
export async function runIndexRepair(
  ctx: RepairContext, invalidate: (ids: number[]) => void, engine = indexingEngine,
): Promise<{ summary: RepairReport; completed: boolean; scopeComplete: boolean; stopped?: RepairStopped['reason'];
    checkedScope?: StableIdentity[] }> {
  const { store, logger, modelId, progress } = ctx;
  const summary = repairReport();
  const stopped = (reason: RepairStopped['reason']) =>
    ({ summary, completed: false, scopeComplete: false, stopped: reason });
  if (!canRunRepair(modelId, getActiveModelId())) return stopped('model');
  const request = ctx.request ?? freezeRequest(modelId);
  if (request.modelId !== modelId || request.mode === 'intermediate') throw new Error('Invalid repair request');
  const checkpoint = async () => {
    engine.checkRunning();
    if (progress) {
      await progress.waitIfPaused();
      if (progress.isCancelled()) throw new RepairStopped('cancelled');
    }
    if (!canRunRepair(modelId, getActiveModelId())) throw new RepairStopped('model');
    if (request.includeChildNotes && !Zotero.Prefs.get('zotseek.indexNotes', true)) throw new RepairStopped('notes');
  };

  const selection = ctx.selection ?? (ctx.items && repairSelection(ctx.items));
  const scope = { complete: true };
  const ids = ctx.confirmed?.ids ?? await store.listIndexedIdentities(modelId, true, scope, selection);
  summary.incompleteAccess = !(ctx.confirmed?.complete ?? scope.complete);
  await waitForLibraryItems(ids.map(id => localLibraryIDFromKey(id.libraryKey)));
  const items = ids.map(id => {
    const access = resolveItemAccess(id);
    return access.state === 'ready' ? Zotero.Items.get(access.itemId) : null;
  });
  engine.checkRunning();
  const clearMarker = rememberRepair(request, selection, ctx.confirmReplacement);
  if (!clearMarker) return stopped('cancelled');
  try {
    await checkpoint();
    const { targets, removed, excluded } = await engine.select(store, items, 'model', checkpoint);
    summary.skippedMissing = removed;
    summary.excluded = excluded;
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
      onVerified: (...args) => recordVerification(summary, ...args),
    }, invalidate);
    summary.skippedMissing += result.removed;
  } catch (e: unknown) {
    if (e instanceof ReductionDeclined || e instanceof RepairStopped) {
      const reason = e instanceof RepairStopped ? e.reason : 'cancelled';
      // A revoked permission suspends the original request. Explicit cancellation ends it.
      if (reason === 'cancelled') clearMarker();
      return stopped(reason);
    }
    // Unexpected interruptions leave the intent for a confirmed restart.
    throw e;
  }
  clearMarker();
  const scopeComplete = !selection && !summary.incompleteAccess && !summary.skippedMissing && !summary.excluded &&
    !summary.pending && !summary.deferred && !summary.retryLater;
  logger.info(`Repair of ${modelId}: ${summary.checked} checked, ${summary.repaired} repaired, ` +
    `${summary.untouched} unchanged, ${summary.retryLater} to retry`);
  return { summary, completed: true, scopeComplete, checkedScope: ids };
}
