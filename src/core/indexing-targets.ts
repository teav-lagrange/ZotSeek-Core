import { nativeLog } from '../utils/logger';
import type { IVectorStore } from './storage-factory';
import type { ExtractedChunks } from './text-extractor';
import { identityFromItem } from './identity-resolver';
import { getActiveModelId } from './model-registry';
import { DOCUMENT_TEXT_SOURCES } from './index-integrity';

declare const Zotero: any;

/**
 * Check if an item has the exclusion tag (module-level to avoid prototype issues)
 */
export function hasExcludeTag(item: any): boolean {
  // Use Zotero global directly (not getZotero()) to avoid IIFE scope issues
  try {
    const excludeTag = Zotero.Prefs.get('zotseek.excludeTag', true);
    if (!excludeTag) return false;
    return item.getTags?.()?.some((t: any) => t.tag === excludeTag) ?? false;
  } catch {
    return false;
  }
}

/** Chunk types that carry document body text (one definition, in index-integrity). */
const DOCUMENT_CHUNK_TYPES = DOCUMENT_TEXT_SOURCES;

/**
 * Whether the file of each PDF or snapshot attachment of the item is on this
 * computer, one entry per attachment. Linked URLs have no file and are left
 * out; an attachment whose check fails counts as missing.
 */
export async function documentFilesPresent(item: any): Promise<boolean[]> {
  const present: boolean[] = [];
  for (const attId of (item?.getAttachments?.() || []) as number[]) {
    const att = await Zotero.Items.getAsync(attId);
    if (!att || !att.isAttachment?.()) continue;
    if (!(att.isPDFAttachment() || att.isSnapshotAttachment())) continue;
    if (att.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL) continue;
    try {
      present.push(!!(await att.fileExists()));
    } catch {
      present.push(false);
    }
  }
  return present;
}

/**
 * Whether the item has a PDF attachment registered in Zotero, regardless of
 * whether its file can be opened right now. An unreachable file is precisely
 * the case this is used to detect, so file existence is deliberately not part
 * of the test.
 */
export async function hasPDFAttachment(item: any): Promise<boolean> {
  try {
    const attachmentIDs: number[] = item?.getAttachments?.() || [];
    for (const attId of attachmentIDs) {
      const att = await Zotero.Items.getAsync(attId);
      if (!att || typeof att.isAttachment !== 'function' || !att.isAttachment()) continue;
      if ((att.attachmentMIMEType || '') === 'application/pdf') return true;
      const path = att.getFilePath?.() || '';
      if (path && /\.pdf$/i.test(path)) return true;
    }
  } catch (e: any) {
    nativeLog.debug(`hasPDFAttachment failed for item ${item?.id}: ${e?.message || e}`);
  }
  return false;
}

/**
 * Decide which of the freshly extracted items a RE-INDEX path may write.
 *
 * Two paths replace an already-indexed item's chunks rather than adding to
 * them: the auto-index path, which runs unattended off an ordinary user
 * action, and the notes backfill, whose candidate set is by definition items
 * that already have chunks under the active model. Both are more exposed than
 * ordinary bulk indexing, which only ever writes items that have no chunks
 * yet and so can never overwrite anything.
 *
 * Two guards, both drops rather than partial writes:
 *
 *  - Unchanged content. The stored hash for the active model already matches,
 *    so the write would produce byte-identical chunks. This removes the entire
 *    no-op re-index path, which is the common case for note notifications.
 *  - A previously-indexed item's full mode re-index produced no document body
 *    although the item has a PDF. The file is unreachable (a linked file on an
 *    unmounted volume, download-as-needed) or PDFWorker failed; replacing a
 *    fully indexed paper with a single summary chunk would be invisible
 *    damage, because item_models survives so the item still reads as indexed
 *    and every bulk path skips it afterwards. Only clearing and rebuilding the
 *    index repairs that. This guard only applies to a genuine re-index: an
 *    item's first indexing pass falls through and is written abstract-only,
 *    same as before this guard existed, so a scanned/image-only PDF (which
 *    never has extractable text) or an ordinary PDF whose extraction simply
 *    hasn't finished yet still gets its imperfect-but-real abstract-only
 *    index instead of being skipped forever.
 *
 * Module-level rather than a class method: SpiderMonkey does not reliably
 * register methods added to the class compiled into this esbuild IIFE bundle.
 */
export async function filterReindexTargets(
  store: IVectorStore,
  extracted: ExtractedChunks[],
  indexingMode: string,
  logger: { info: (...args: any[]) => void; warn: (...args: any[]) => void },
): Promise<ExtractedChunks[]> {
  const modelId = getActiveModelId();
  const keep: ExtractedChunks[] = [];

  for (const e of extracted) {
    const item = Zotero.Items.get(e.itemId);
    const identity = item ? identityFromItem(item) : null;

    if (identity) {
      let changed = true;
      try {
        changed = await store.needsReindexByIdentity(
          identity.libraryKey, identity.itemKey, e.contentHash, modelId
        );
      } catch (err: any) {
        // A failed lookup must not block indexing; fall through and write.
        logger.warn(`Re-index check failed for item ${e.itemId}: ${err?.message || err}`);
      }
      if (!changed) {
        logger.info(`Skipping item ${e.itemId}: content unchanged since the last index`);
        continue;
      }
    }

    if (indexingMode === 'full' && !e.chunks.some(c => DOCUMENT_CHUNK_TYPES.has(c.type))) {
      let alreadyIndexed = false;
      if (identity) {
        try {
          alreadyIndexed = await store.isIndexedByIdentity(identity.libraryKey, identity.itemKey);
        } catch (err: any) {
          // A failed lookup must not block indexing; fall through and write.
          logger.warn(`Indexed-status check failed for item ${e.itemId}: ${err?.message || err}`);
        }
      }

      if (alreadyIndexed && item && await hasPDFAttachment(item)) {
        logger.warn(
          `Skipping re-index of item ${e.itemId}: full mode produced no document text ` +
          `although the item has a PDF and was already indexed (file unreachable or ` +
          `extraction failed). Keeping the existing chunks rather than replacing them ` +
          `with a summary.`
        );
        continue;
      }
    }

    keep.push(e);
  }

  return keep;
}
