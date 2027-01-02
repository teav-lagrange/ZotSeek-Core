/** Observe the current Zotero children, then read each requested source in isolation. */
import type { Attempt, Passage, Scope, Source } from './index-rows-v34';
import type { Snapshot } from './index-store-v34';
import { NUMBER_SETTINGS } from './index-settings';
import { ZoteroAPI } from '../utils/zotero-api';
import { itemTitle } from '../utils/item-metadata';
import { noteHtmlToText } from '../utils/note-text';
import {
  chunkAttachmentPages, chunkNotesEx, chunkSummary, getChunkOptionsFromPrefs,
  type ChunkOptions, type NoteSource, type PageText,
} from '../utils/chunker';

declare const Zotero: any;

type TextPassage = Omit<Passage, 'embedding' | 'chunkText'> & { chunkText: string };
type Child = { sourceType: Exclude<Source, 'summary'>; key: string; item: any };
type Issue = { sourceType: Source | 'attachment'; key?: string; pages?: number[] };
const api = new ZoteroAPI();
const sourceOrder = { html: 0, pdf: 1, note: 2 };

export interface SourceRead {
  title: string;
  abstract: string | null;
  chunks: TextPassage[];
  success: boolean;
  contentHash: string;
  wasTruncated: boolean;
  removedSources: NonNullable<Attempt['removedSources']>;
  /** Transient evidence only. Keep the durable incident at request level. */
  issues: Issue[];
}

function attachmentType(item: any): 'html' | 'pdf' | undefined {
  if (item.attachmentLinkMode != null &&
      item.attachmentLinkMode === Zotero.Attachments?.LINK_MODE_LINKED_URL) return;
  if (item.isPDFAttachment()) return 'pdf';
  if (item.isSnapshotAttachment()) return 'html';
}

function bodyPrefix(title: string): string {
  // Avoid splitting an astral character at the old 200-unit boundary.
  return title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
}

/** An incomplete list cannot establish that an old attachment or note disappeared.
 * Keep the two inventories independent so a note failure cannot hide a PDF removal. */
async function observeChildren(item: any, scope: Scope, previous: Snapshot, issues: Issue[]) {
  const sources: Child[] = [];
  const removedSources: { sourceType: Child['sourceType']; key: string }[] = [];
  for (const notes of [false, true]) {
    if (notes ? !scope.includeChildNotes : scope.mode !== 'full') continue;
    const unknown: Issue = { sourceType: notes ? 'note' : 'attachment' };
    let ids: number[];
    try {
      ids = notes ? item.getNotes() : item.getAttachments();
      if (!Array.isArray(ids)) throw new Error('Missing child list');
    } catch {
      issues.push(unknown);
      continue;
    }
    const known = new Map<string, Child['sourceType']>();
    let complete = true;
    for (const id of new Set(ids)) {
      try {
        const child = Zotero.Items.get(id) || await Zotero.Items.getAsync(id);
        if (!child?.key?.trim() || child.id !== id ||
            (child.libraryID != null && child.libraryID !== item.libraryID) ||
            (child.parentID !== undefined && child.parentID !== item.id) ||
            (notes && child.isNote && !child.isNote()) || known.has(child.key)) {
          throw new Error('Unresolved child identity');
        }
        if (child.deleted) continue;
        const sourceType = notes ? 'note' : attachmentType(child);
        if (!sourceType) {
          if (previous.chunks.some(c => c.attachmentKey === child.key)) {
            throw new Error('Unconfirmed change of attachment type');
          }
          continue;
        }
        sources.push({ sourceType, key: child.key, item: child });
        known.set(child.key, sourceType);
      } catch {
        complete = false;
        issues.push(unknown);
      }
    }
    if (!complete) continue;
    const missing = new Map<string, Child['sourceType']>();
    for (const { sourceType, attachmentKey, noteKey } of previous.chunks) {
      if (sourceType === 'summary' || notes !== (sourceType === 'note')) continue;
      const key = notes ? noteKey : attachmentKey;
      if (key && known.get(key) !== sourceType) missing.set(key, sourceType);
    }
    for (const [key, sourceType] of missing) removedSources.push({ sourceType, key });
  }
  // Sorting before chunking makes both the budget and the hash independent of UI order.
  sources.sort((a, b) => sourceOrder[a.sourceType] - sourceOrder[b.sourceType] ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { sources, removedSources };
}

/** A cache shorter than one earlier passage could be incomplete (#208).
 * Check the local snapshot only in that case. No HTML is rendered or executed. */
async function confirmsSnapshot(item: any, text: string, previous: Snapshot): Promise<boolean> {
  const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
  const prefix = bodyPrefix(previous.title ?? '') + '\n\n';
  const cached = normalize(text);
  const shorter = previous.chunks.some(c => {
    if (c.sourceType !== 'html' || c.attachmentKey !== item.key || !c.chunkText) return false;
    const body = c.chunkText.startsWith(prefix) ? c.chunkText.slice(prefix.length) : c.chunkText;
    return normalize(body).length > cached.length;
  });
  if (!shorter) return true;
  const path = await item.getFilePathAsync();
  if (!path) return false;
  const html = await Zotero.File.getContentsAsync(path, item.attachmentCharset);
  const body = /<body\b[^>]*>([\s\S]*)<\/body\s*>/i.exec(html)?.[1] ?? html;
  return normalize(noteHtmlToText(body)) === cached;
}

/** A PDF cache provides searchable text but cannot attest to physical page locations.
 * An empty snapshot cache is inconclusive, even when the file is present. */
async function readAttachment(
  child: Child, previous: Snapshot, issues: Issue[],
): Promise<{ pages: PageText[]; physical: boolean }> {
  const { item, sourceType, key } = child;
  let online = false;
  try { online = !item.fileExists || await item.fileExists(); }
  catch { /* The individual cache may still be readable. */ }
  if (sourceType === 'pdf') {
    const result = online ? await api.readPdfPages(item) : null;
    if (result && result.attachmentKey !== key) throw new Error('PDF identity changed');
    if (result?.failedPages.length) issues.push({ sourceType, key, pages: result.failedPages });
    else if (!result?.totalPages) issues.push({ sourceType, key });
    if (result && (result.pages.length || !result.failedPages.length)) {
      if (!result.pages.length && previous.chunks.some(c => c.attachmentKey === key)) {
        issues.push({ sourceType, key });
      }
      return { pages: result.pages, physical: true };
    }
  }
  const text = (await item.attachmentText)?.trim();
  if (sourceType === 'html' && (!text || !online ||
      (Zotero.Fulltext?.isFullyIndexed && !await Zotero.Fulltext.isFullyIndexed(item)) ||
      !await confirmsSnapshot(item, text, previous))) {
    issues.push({ sourceType, key });
  }
  // The chunker treats the entire cache as one text block. Drop its synthetic location.
  return { pages: text ? [{ text, pageNumber: 1 }] : [], physical: false };
}

/** v1 hashes UTF-8 JSON tuples. Preserve duplicate passages and their order
 * within a source. The hash describes the result, independent of preference values. */
async function fingerprint(
  title: string, abstract: string | null, children: Child[], passages: TextPassage[],
): Promise<string> {
  const sources = [['summary', null], ...children.map(c => [c.sourceType, c.key])];
  const text = passages.map(c => [
    c.sourceType, c.attachmentKey ?? c.noteKey, c.textSource, c.chunkText,
    c.pageNumber, c.paragraphIndex, c.startChar, c.endChar, c.bbox,
  ]);
  const host = globalThis.crypto?.subtle && globalThis.TextEncoder ? globalThis : Zotero.getMainWindow();
  const data = new host.TextEncoder().encode(JSON.stringify([title, abstract, sources, text]));
  const hash = await host.crypto.subtle.digest('SHA-256', data);
  return 'v1:sha256:' + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function readSources(
  item: any, scope: Scope, previous: Snapshot, options: ChunkOptions = getChunkOptionsFromPrefs(Zotero),
): Promise<SourceRead> {
  if (scope.mode !== 'abstract' && scope.mode !== 'full') throw new Error('Unsupported indexing mode');
  const issues: Issue[] = [];
  const chunks: TextPassage[] = [];
  let title = previous.title ?? '';
  let abstract = previous.abstract;
  let wasTruncated = false;
  try {
    title = itemTitle(item);
    abstract = item.getField('abstractNote') || null;
    const summary = chunkSummary(title, abstract, options);
    wasTruncated = summary.wasTruncated;
    for (const c of summary.chunks) {
      chunks.push({ sourceType: 'summary', textSource: 'summary', chunkText: c.text });
    }
  } catch {
    issues.push({ sourceType: 'summary' });
  }

  const { sources, removedSources } = await observeChildren(item, scope, previous, issues);
  const maxChunks = options.maxChunks ?? NUMBER_SETTINGS.maxChunksPerPaper.initial;
  const notes: NoteSource[] = [];
  for (const child of sources) {
    const { sourceType, key } = child;
    const issueCount = issues.length;
    try {
      if (sourceType === 'note') {
        const html = child.item.getNote();
        if (typeof html !== 'string') throw new Error('Unreadable note');
        notes.push({ key, text: noteHtmlToText(html) });
        continue;
      }
      const { pages, physical } = await readAttachment(child, previous, issues);
      const result = chunkAttachmentPages(bodyPrefix(title), pages,
        { ...options, maxChunks: maxChunks - chunks.length });
      wasTruncated ||= result.wasTruncated;
      for (const c of result.chunks) {
        chunks.push({
          sourceType, attachmentKey: key, textSource: c.type, chunkText: c.text,
          ...(physical && { pageNumber: c.pageNumber, paragraphIndex: c.paragraphIndex }),
        });
      }
    } catch {
      if (issues.length === issueCount) issues.push({ sourceType, key });
    }
  }
  const noteResult = chunkNotesEx(title, notes, options);
  for (const c of noteResult.chunks) {
    chunks.push({ sourceType: 'note', noteKey: c.noteKey, textSource: 'note', chunkText: c.text });
  }
  return {
    title, abstract, chunks, removedSources, issues, success: !issues.length,
    wasTruncated: wasTruncated || noteResult.wasTruncated,
    contentHash: await fingerprint(title, abstract, sources, chunks),
  };
}
