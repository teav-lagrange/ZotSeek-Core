/** Frozen v33 regression fixture. Only the test suite uses this path. */
import { nativeLog } from '../../../src/utils/logger';
import { registeredPdfId } from '../../../src/utils/zotero-api';
import type { IVectorStore } from './store';
import { collectNoteChunks, hashPassages, type ExtractedChunks, type StoredNotes } from '../../../src/core/text-extractor';
import { chunkDocumentEx, chunkDocumentWithPagesEx, getChunkOptionsFromPrefs, getIndexingMode, type ChunkOptions } from '../../../src/utils/chunker';
import { itemTitle } from '../../../src/utils/item-metadata';
import type { IndexedInput, StoredDocument } from '../../../src/core/storage-types';
import { identityFromItem, type StableIdentity } from '../../../src/core/identity-resolver';
import { getActiveModelId } from '../../../src/core/model-registry';
import { DOCUMENT_TEXT_SOURCES } from '../../../src/core/index-integrity';

declare const Zotero: any;

/**
 * Whether the file of each PDF or snapshot attachment of the item is on this
 * computer, one entry per attachment. Linked URLs have no file and are left
 * out; an attachment whose check fails counts as missing.
 */
export async function documentFilesPresent(item: any): Promise<boolean[]> {
  const present: boolean[] = [];
  for (const attId of item.getAttachments()) {
    const att = await Zotero.Items.getAsync(attId);
    if (!att) throw new Error(`Cannot resolve attachment ${attId}`);
    if (att.deleted || !att.isAttachment?.()) continue;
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
 * of the test. Only a successful lookup can confirm a removal.
 */
export async function pdfAttachmentState(item: any): Promise<'present' | 'absent' | 'unknown'> {
  try {
    const attachmentIDs = item?.getAttachments?.();
    if (!Array.isArray(attachmentIDs)) return 'unknown';
    for (const attId of attachmentIDs) {
      const att = await Zotero.Items.getAsync(attId);
      if (!att) return 'unknown';
      if (att.deleted || !att.isAttachment?.()) continue;
      if (att.isPDFAttachment?.() || att.attachmentMIMEType === 'application/pdf') return 'present';
      const path = att.getFilePath?.() || '';
      if (path && /\.pdf$/i.test(path)) return 'present';
    }
    return 'absent';
  } catch (e: any) {
    nativeLog.debug(`Cannot check attachments for item ${item?.id}: ${e?.message || e}`);
    return 'unknown';
  }
}

/** Blank pages and user limits do not appear in the reader's error list. */
export function warnFailedPdf(row: ExtractedChunks, logger: { warn(...args: any[]): void }, partial = false): void {
  const target = row.failedPages?.length ? 'pages ' + row.failedPages.join(', ') : row.unavailablePdfKey ?? 'file';
  const action = partial ? 'Keeping available passages for a retry.' : 'Skipping write.';
  logger.warn(`Item ${row.itemId}: could not read PDF ${target}. ${action}`);
}

export type IndexedSource = Pick<IndexedInput, 'pdfKey' | 'needsRetry' | 'hasDocument'>;
export type ManualUpdates = Map<number, IndexedSource & { storedNotes?: StoredNotes }>;

/** The database flag combines PDF and note truncation. Only for a truncated
 * item with notes, compare the old passages without the note-limit marker.
 * A matching digest means only the document was truncated. */
export async function savedNotes(
  store: IVectorStore, identity: StableIdentity, modelId: string, input: IndexedInput,
): Promise<StoredNotes> {
  const { notes } = input;
  if (!notes.length || !input.wasTruncated) return { notes, wasTruncated: false };
  if (!input.contentHash) return { notes, wasTruncated: true };
  const doc = input.hasDocument
    ? await store.getStoredDocument(identity.libraryKey, identity.itemKey, modelId) : null;
  const previous = [...input.summary.map(text => ({ text })), ...(doc?.passages ?? []), ...notes];
  return { notes, wasTruncated: hashPassages(previous) !== input.contentHash };
}

/** Keep the old chunks only when needed. An empty list means no notes, while
 * undefined tells extraction to defer if notes get disabled in the meantime. */
async function updateInput(store: IVectorStore, id: StableIdentity, modelId: string, input: IndexedInput, includeNotes: boolean) {
  const { pdfKey, needsRetry, hasDocument } = input;
  const storedNotes = includeNotes && input.notes.length ? undefined : await savedNotes(store, id, modelId, input);
  return { pdfKey, needsRetry, hasDocument, storedNotes };
}

/** Manual selection already looked up the source. Other paths read the
 * active model's inputs for just this checkpoint. */
export async function indexedSources(store: IVectorStore, items: any[], modelId: string, updates?: ManualUpdates) {
  if (updates) return updates;
  const ids = items.map(identityFromItem);
  const inputs = await store.getIndexedInputs(ids.filter(id => id != null), modelId);
  const sources: ManualUpdates = new Map();
  const includeNotes = !!Zotero.Prefs.get('zotseek.indexNotes', true);
  for (const [i, id] of ids.entries()) {
    if (!id) continue;
    const input = inputs.get(`${id.libraryKey}|${id.itemKey}`);
    if (input) sources.set(items[i].id, await updateInput(store, id, modelId, input, includeNotes));
  }
  return sources;
}

/** v33 predates an explicit extraction path. Full metadata was already
 * compared, so recognize the saved summary from either PDF chunker. */
async function matchesSummary(item: any, input: IndexedInput, options: ChunkOptions): Promise<boolean> {
  const { title, abstract, summary } = input;
  const matches = (chunks: { text: string }[]) => chunks.length === summary.length &&
    chunks.every((chunk, i) => chunk.text === summary[i]);
  if (matches(chunkDocumentEx(title, abstract, null, 'abstract', options).chunks)) return true;
  return matches(chunkDocumentWithPagesEx(title, abstract, null, 'abstract', options).chunks) &&
    (!!input.pdfKey || await pdfAttachmentState(item) === 'present');
}

/** Compare the inputs that can be edited in Zotero, without opening any PDFs.
 * Use bounded reads so a library update never retains every note in memory. */
export async function selectManualChanges(
  store: IVectorStore, items: any[], identities: Array<{libraryKey: string; itemKey: string}>,
  checkpoint?: () => Promise<void>,
) {
  const targets: any[] = [];
  const updates: ManualUpdates = new Map();
  const modelId = getActiveModelId();
  const options = getChunkOptionsFromPrefs(Zotero);
  const full = getIndexingMode(Zotero) === 'full';
  const includeNotes = !!Zotero.Prefs.get('zotseek.indexNotes', true);
  for (let start = 0; start < items.length; start += 200) {
    await checkpoint?.();
    const ids = identities.slice(start, start + 200);
    const inputs = await store.getIndexedInputs(ids, modelId);
    for (const [i, id] of ids.entries()) {
      const item = items[start + i];
      const input = inputs.get(`${id.libraryKey}|${id.itemKey}`);
      if (input) {
        try {
          const title = itemTitle(item) || 'Untitled';
          const abstract = item.getField('abstractNote') || null;
          // Removing the indexed article is an edit even when a supplement
          // remains attached. Reordering attachments alone changes nothing.
          const detached = full && input.hasDocument && (input.pdfKey
            ? await registeredPdfId(item, input.pdfKey) == null
            : item.getAttachments?.()?.length === 0);
          // An abstract pass cannot restore missing document pages. It only
          // needs to run if its own inputs changed.
          const retry = input.needsRetry && (full || (!input.hasDocument && await pdfAttachmentState(item) === 'absent'));
          if (!detached && !retry && input.title === title && input.abstract === abstract) {
            const notes = await collectNoteChunks(item, title, { ...options, storedNotes: input });
            const parts = notes?.chunks ?? [];
            const sameNotes = parts.length === input.notes.length &&
              parts.every((c, j) => c.text === input.notes[j].text && c.noteKey === input.notes[j].noteKey);
            if (sameNotes && (!notes?.wasTruncated || input.wasTruncated) &&
                await matchesSummary(item, input, options)) continue;
          }
        } catch {
          // Let normal extraction report unreadable items in the progress window.
        }
        updates.set(item.id, await updateInput(store, id, modelId, input, includeNotes));
      }
      targets.push(item);
    }
  }
  return { targets, updates };
}

/** Abstract-mode edits and unavailable snapshots can update a full index with
 * no access to the original file. Reserve the existing document slots and
 * compute the same content hash as a full extraction (summary, body, notes).
 * Only the new summary and notes go through the embedding pipeline. */
function withStoredDocument(row: ExtractedChunks, doc: StoredDocument): ExtractedChunks {
  const occupied = new Set(doc.passages.map(p => p.index));
  const summary = row.chunks.filter(c => c.type === 'summary');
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
    preservedDocument: doc.partial ? 'partial' : 'complete',
    // No real digest is empty. Keep the retry visible across restarts and
    // abstract edits until a full read succeeds or the attachment is removed.
    contentHash: row.snapshotUnavailable || doc.retrySnapshot
      ? '' : hashPassages([...summary, ...doc.passages, ...notes], row.notesTruncated),
    pagesIndexed: doc.pagesIndexed,
    pagesTotal: doc.pagesTotal,
    wasTruncated: row.wasTruncated || doc.wasTruncated,
  };
}

/** Preserve a previous document even if the latest extraction returns
 * only a summary. An image-only first pass can legitimately end there. */
function shouldRetainPdf(row: ExtractedChunks, source?: IndexedSource) {
  return !!source && !row.preservedDocument && !row.incompletePdf &&
    (!row.blankPdf || source.hasDocument) && !row.chunks.some(c => DOCUMENT_TEXT_SOURCES.has(c.type));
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
  sources?: ReadonlyMap<number, IndexedSource>,
) {
  const modelId = getActiveModelId();
  const targets: ExtractedChunks[] = [];
  let unchanged = 0;
  let retainedPdfs = 0;
  let retainedSnapshots = 0;

  for (let e of extracted) {
    const item = Zotero.Items.get(e.itemId);
    const identity = item ? identityFromItem(item) : null;

    if (updates && !updates.has(e.itemId)) {
      targets.push(e);
      continue;
    }
    if (e.pendingReplacement) {
      // Remove the detached source even if the remaining file is offline.
      targets.push({ ...e, contentHash: '' });
      continue;
    }
    if (identity && (indexingMode === 'abstract' || e.snapshotUnavailable)) {
      const doc = await store.getStoredDocument(identity.libraryKey, identity.itemKey, modelId);
      if (!doc && indexingMode === 'abstract' && sources?.get(e.itemId)?.needsRetry
          && await pdfAttachmentState(item) !== 'absent') {
        // A metadata-only edit cannot finish an earlier PDF extraction.
        e = { ...e, incompletePdf: true };
      }
      if (doc) {
        e = withStoredDocument(e, doc);
        if (e.snapshotUnavailable) {
          logger.warn(`Item ${e.itemId}: snapshot unavailable. Keeping previous passages for a retry.`);
          retainedSnapshots++;
        }
      }
    }
    // A missing PDF can produce the same summary as a previous run. Check
    // this before comparing hashes, so that case never looks up to date.
    if (indexingMode === 'full' && shouldRetainPdf(e, sources?.get(e.itemId)) && await pdfAttachmentState(item) !== 'absent') {
      logger.warn(`Item ${e.itemId}: PDF yielded no text. Keeping the previous passages for a retry.`);
      retainedPdfs++;
      continue;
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
        unchanged++;
        logger.info(`Skipping item ${e.itemId}: content unchanged since the last index`);
        continue;
      }
    }

    targets.push(e);
  }

  return { targets, unchanged, retainedPdfs, retainedSnapshots };
}
