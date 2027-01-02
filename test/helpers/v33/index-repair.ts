/** Frozen v33 regression fixture. Only the test suite uses this path. */
import { getIndexingMode, hasExcludeTag } from '../../../src/core/index-settings';
import { waitForLibraryItems } from '../../../src/utils/library-items';
import { indexingEngine } from './indexing-engine';
import { rememberScope } from '../../../src/core/indexing-resume';
import type { IVectorStore } from './store';
import { getActiveModelId } from '../../../src/core/model-registry';
import { warnFailedPdf, pdfAttachmentState, documentFilesPresent, savedNotes } from './indexing-targets';
import { identityFromItem, localItemIDFromIdentity, localLibraryIDFromKey } from '../../../src/core/identity-resolver';
import { textExtractor, type ExtractedChunks, type StoredNotes } from '../../../src/core/text-extractor';
import {
  DOCUMENT_TEXT_SOURCES, canRunRepair, inferIndexedMode, shouldIncludeNotes, repairReasons,
  keepExistingOnEmptyFullExtraction, keepExistingWhenFileMissing, emptyRepairSummary, type RepairSummary,
} from '../../../src/core/index-integrity';
import { getString } from '../../../src/utils/locale';
import { getChunkOptionsFromPrefs } from '../../../src/utils/chunker';
import type { StableProgressWindow } from '../../../src/utils/stable-progress';

declare const Zotero: any;

export interface RepairContext {
  store: IVectorStore;
  logger: { info(...a: any[]): void; warn(...a: any[]): void; debug(...a: any[]): void };
  modelId: string;
  /** Candidates; null entries count as vanished. Omitted: every indexed item. */
  items?: any[];
  progress?: StableProgressWindow;
  filesPresent?: typeof documentFilesPresent;
}

/** Thrown from progress callbacks to stop a repair; never escapes runIndexRepair. */
class RepairStopped extends Error {}

/**
 * Verify and Repair Index: re-extract every item indexed under the model the
 * way it was indexed (its own mode, its notes only if it already has note
 * chunks, current chunk size and cap) and rewrite only the items whose stored
 * chunks no longer match: changed text (#68), missing chunks (#53), note chunks
 * without a note_key (#52). Unchanged items are never written. Rewrites go
 * through embedding reuse, so only text that is new is embedded.
 *
 *
 * Returns completed: false when cancelled or when the active model is not the
 * one the run is for. A finished subset cannot certify a whole model.
 */
export async function runIndexRepair(
  ctx: RepairContext, invalidate: (ids: number[]) => void, engine = indexingEngine,
): Promise<{ summary: RepairSummary; completed: boolean; scopeComplete: boolean }> {
  const { store, logger, modelId, progress } = ctx;
  const summary = emptyRepairSummary();
  const scope = { complete: !ctx.items };
  if (!canRunRepair(modelId, getActiveModelId())) {
    logger.warn(`Repair for ${modelId} not started: the active model is ${getActiveModelId()}`);
    return { summary, completed: false, scopeComplete: false };
  }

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
    const reasonsByItem = new Map<number, ReturnType<typeof repairReasons>>();
    await engine.process(store, logger, items, modelId, {
      kind: 'repair',
      checkpoint,
      async extract({ items: batch, start }) {
        reasonsByItem.clear();
        const toRewrite: ExtractedChunks[] = [];
        for (let k = 0; k < batch.length; k++) {
          await checkpoint();
          const item = batch[k];
          progress?.updateProgressWithETA(
            getString('repair-checking', { current: start + k + 1, total: items.length }),
            start + k, items.length
          );
          if (!item || item.deleted) {
            summary.skippedMissing++;
            continue;
          }
          if (hasExcludeTag(item)) continue;
          const identity = identityFromItem(item);
          const profile = identity
            ? await store.getItemChunkProfile(identity.libraryKey, identity.itemKey, modelId)
            : null;
          if (!identity || !profile) {
            summary.skippedMissing++;
            continue;
          }
          summary.checked++;

          const storedMode = inferIndexedMode(profile);
          // A partial summary can mean a missing PDF or a failed note
          // embedding in abstract mode. Neither read the PDF nor complete
          // coverage from the summary unless a full pass is authorized.
          const pendingPdf = profile.partial && storedMode === 'abstract' ? await pdfAttachmentState(item) : undefined;
          if (pendingPdf === 'unknown') {
            summary.skippedUnreadable++;
            logger.warn(`Repair: could not check attachments for item ${item.id}, leaving it pending`);
            continue;
          }
          if (pendingPdf === 'present' && getIndexingMode(Zotero) === 'abstract') {
            summary.untouched++;
            logger.info(`Repair: left item ${item.id} pending in abstract mode`);
            continue;
          }
          const mode = pendingPdf === 'present' ? 'full' : storedMode;
          // A located PDF is checked by the page reader. Other attachments
          // (for example an offline supplement) do not supply its text.
          if (mode === 'full' && (ctx.filesPresent || !profile.pdfKey)) {
            let files: boolean[];
            try {
              files = await (ctx.filesPresent ?? documentFilesPresent)(item);
            } catch (error) {
              summary.skippedUnreadable++;
              logger.warn(`Repair: could not check files for item ${item.id}`, error);
              continue;
            }
            if (keepExistingWhenFileMissing(mode, files)) {
              summary.keptUnreachable++;
              logger.warn(`Repair: kept item ${item.id} as is, a PDF or snapshot file is not on this computer`);
              continue;
            }
          }
          const includeNotes = shouldIncludeNotes(profile);
          let storedNotes: StoredNotes | undefined;
          if (includeNotes && !Zotero.Prefs.get('zotseek.indexNotes', true)) {
            const inputs = await store.getIndexedInputs([identity], modelId);
            const old = inputs.get(`${identity.libraryKey}|${identity.itemKey}`);
            if (!old || old.notes.length !== profile.sourceCounts.note) {
              summary.skippedUnreadable++;
              logger.warn(`Repair: could not recover stored notes for item ${item.id}`);
              continue;
            }
            storedNotes = await savedNotes(store, identity, modelId, old);
          }
          const extracted = await textExtractor.extractChunksFromItem(item, mode, {
            ...getChunkOptionsFromPrefs(Zotero),
            includeNotes, storedNotes,
            requireCompleteNotes: true,
          }, undefined, profile.pdfKey);
          if (!extracted) {
            summary.skippedUnreadable++;
            continue;
          }
          if (extracted.pendingReplacement) {
            // The old article is gone. Clear its stale links and leave the
            // replacement eligible for a full Update.
            toRewrite.push(extracted);
            continue;
          }
          if (extracted.unavailablePdfKey || extracted.incompletePdf ||
              extracted.failedPages?.length || extracted.snapshotUnavailable) {
            if (!extracted.snapshotUnavailable) warnFailedPdf(extracted, logger);
            summary.keptUnreachable++;
            if (extracted.snapshotUnavailable) logger.warn(`Repair: kept item ${item.id}, snapshot unavailable`);
            continue;
          }
          const hasDocument = extracted.chunks.some((c) => DOCUMENT_TEXT_SOURCES.has(c.type));
          if (mode === 'full' && !hasDocument && (!extracted.blankPdf || storedMode === 'full')
              && keepExistingOnEmptyFullExtraction(mode, hasDocument, await pdfAttachmentState(item) !== 'absent')) {
            summary.keptUnreachable++;
            logger.warn(`Repair: kept item ${item.id} as is, its PDF gave no text (unreachable?)`);
            continue;
          }

          const reasons = repairReasons(profile, { contentHash: extracted.contentHash, chunkCount: extracted.chunks.length });
          if (reasons.length === 0) {
            summary.untouched++;
            continue;
          }
          logger.debug(`Repair: item ${item.id} needs ${reasons.join(', ')}`);
          reasonsByItem.set(extracted.itemId, reasons);
          toRewrite.push(extracted);
        }
        return toRewrite;
      },
      onSaving(_, embedded) {
        summary.chunksReused += embedded.reused;
        summary.chunksEmbedded += embedded.embeddings.size - embedded.reused;
      },
      onCommit(_: unknown, write: import('./indexing-batch').BatchWrite) {
        summary.retryLater += write.keptOldItemIds.size + write.skipItemModelsFor.size;
        for (const itemId of write.recordedItemIds) {
          const reasons = reasonsByItem.get(itemId);
          if (!reasons) {
            summary.retryLater++;
            continue;
          }
          summary.repaired++;
          for (const reason of reasons) summary.reasons[reason]++;
        }
      },
    }, invalidate);
  } catch (e: any) {
    if (e instanceof RepairStopped) {
      logger.info(`Repair stopped: ${e.message}`);
      // An explicit stop is the user's choice (or a model switch): no resume prompt.
      clearMarker();
      return { summary, completed: false, scopeComplete: false };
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
