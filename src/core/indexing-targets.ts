import { nativeLog } from '../utils/logger';
import type { IVectorStore } from './storage-factory';
import { collectNoteChunks, hashPassages, type ExtractedChunks } from './text-extractor';
import { chunkDocumentEx, getChunkOptionsFromPrefs } from '../utils/chunker';
import { itemTitle } from '../utils/item-metadata';
import type { IndexedInput, StoredDocument } from './storage-types';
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

export type ManualUpdates = Map<number, IndexedInput['notes']>;

/** Compare the inputs that can be edited in Zotero, without opening any PDFs.
 * Use bounded reads so a library update never retains every note in memory. */
export async function selectManualChanges(
  store: IVectorStore, items: any[], identities: Array<{libraryKey: string; itemKey: string}>,
  checkpoint?: () => Promise<void>,
) {
  const targets: any[] = [];
  const updates: ManualUpdates = new Map();
  const options = getChunkOptionsFromPrefs(Zotero);
  const includeNotes = !!Zotero.Prefs.get('zotseek.indexNotes', true);
  for (let start = 0; start < items.length; start += 200) {
    await checkpoint?.();
    const ids = identities.slice(start, start + 200);
    const inputs = await store.getIndexedInputs(ids);
    for (const [i, id] of ids.entries()) {
      const item = items[start + i];
      const input = inputs.get(`${id.libraryKey}|${id.itemKey}`);
      if (input) {
        try {
          const title = itemTitle(item) || 'Untitled';
          const abstract = item.getField('abstractNote') || null;
          if (input.title === title && input.abstract === abstract) {
            const summary = chunkDocumentEx(title, abstract, null, 'abstract', options).chunks;
            const notes = includeNotes ? await collectNoteChunks(item, title, options) : null;
            const parts = notes?.chunks ?? [];
            const sameNotes = !includeNotes || (parts.length === input.notes.length &&
              parts.every((c, j) => c.text === input.notes[j].text && c.noteKey === input.notes[j].noteKey));
            if (sameNotes && summary.length === input.summary.length &&
                summary.every((c, j) => c.text === input.summary[j]) &&
                (!notes?.wasTruncated || input.wasTruncated)) continue;
          }
        } catch {
          // Let normal extraction report unreadable items in the progress window.
        }
        // Turning note indexing off stops new reads. Preserve earlier notes.
        updates.set(item.id, includeNotes ? [] : input.notes);
      }
      targets.push(item);
    }
  }
  return { targets, updates };
}

/** Abstract-mode edits and note backfill can update a full index with
 * no access to the original file. Reserve the existing document slots and
 * compute the same content hash as a full extraction (summary, body, notes).
 * Only the new summary and notes go through the embedding pipeline. */
function withStoredDocument(row: ExtractedChunks, doc: StoredDocument): ExtractedChunks {
  const occupied = new Set(doc.passages.map(p => p.index));
  const summary = row.chunks.filter(c => c.type !== 'note');
  const notes = row.chunks.filter(c => c.type === 'note');
  let next = 0;
  const chunks = summary.map(chunk => {
    while (occupied.has(next)) next++;
    return { ...chunk, index: next++ };
  });
  next = Math.max(next, doc.passages[doc.passages.length - 1].index + 1);
  for (const note of notes) chunks.push({ ...note, index: next++ });
  return {
    ...row, chunks,
    contentHash: hashPassages([...summary, ...doc.passages, ...notes], row.notesTruncated),
    pagesIndexed: doc.pagesIndexed,
    pagesTotal: doc.pagesTotal,
    wasTruncated: row.wasTruncated || doc.wasTruncated,
  };
}

/**
 * Auto-indexing and notes backfill may overwrite existing coverage. In abstract
 * mode, include the stored body in change detection and keep its chunk indices.
 * Skip unchanged items and full re-indexes that fail to extract a known PDF.
 * A first pass may still store the summary of a scanned or unavailable PDF.
 */
export async function filterReindexTargets(
  store: IVectorStore,
  extracted: ExtractedChunks[],
  indexingMode: string,
  logger: { info: (...args: any[]) => void; warn: (...args: any[]) => void },
  updates?: ManualUpdates,
): Promise<ExtractedChunks[]> {
  const modelId = getActiveModelId();
  const keep: ExtractedChunks[] = [];

  for (let e of extracted) {
    const item = Zotero.Items.get(e.itemId);
    const identity = item ? identityFromItem(item) : null;

    if (updates && !updates.has(e.itemId)) {
      keep.push(e);
      continue;
    }
    const previousNotes = updates?.get(e.itemId);
    if (previousNotes?.length) {
      const extra = previousNotes.map((c, i) => ({...c, type: 'note' as const, index: e.chunks.length + i}));
      const chunks = [...e.chunks, ...extra];
      e = { ...e, chunks, contentHash: hashPassages(chunks) };
    }
    if (identity) {
      if (indexingMode === 'abstract') {
        const doc = await store.getStoredDocument(identity.libraryKey, identity.itemKey, modelId);
        if (doc) e = withStoredDocument(e, doc);
      }
    }
    // A verified edit can change the stored title or note identity without
    // changing the embedded text, for example a very short abstract.
    if (identity && !updates) {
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
