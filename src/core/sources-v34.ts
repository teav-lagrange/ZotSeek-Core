/** Observe the current Zotero children, then read each requested source in isolation. */
import type { Attempt, Passage, Scope, Source } from './index-rows-v34';
import type { Snapshot } from './index-store-v34';
import { NUMBER_SETTINGS } from './index-settings';
import { ZoteroAPI } from '../utils/zotero-api';
import { itemTitle } from '../utils/item-metadata';
import { noteHtmlToText } from '../utils/note-text';
import {
  chunkAttachmentPages, chunkNotesEx, chunkSummary, getChunkOptionsFromPrefs,
  type ChunkOptions, type PageText,
} from '../utils/chunker';

declare const Zotero: any;

type TextPassage = Omit<Passage, 'embedding' | 'chunkText'> & { chunkText: string };
type Child = { sourceType: Exclude<Source, 'summary'>; key: string; item: any };
type PreviousSources = {
  title: string | null;
  chunks: readonly Pick<Passage, 'sourceType' | 'attachmentKey' | 'noteKey' | 'chunkText' | 'pageNumber'>[];
};
export type SourceLocation = { sourceType: Source | 'attachment'; key?: string; pages?: number[] };
export type SourceIssue = SourceLocation & {
  reason: 'missing' | 'unreadable' | 'unverified' | 'unknown';
};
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
  issues: SourceIssue[];
  /** The first omitted physical page, when known, for each capped source. */
  truncatedSources: SourceLocation[];
}

/** The exact parent inputs to the fingerprint, including mapped display titles. */
export function readSummary(item: any): Pick<SourceRead, 'title' | 'abstract'> {
  return { title: itemTitle(item), abstract: item.getField('abstractNote') || null };
}

export function summaryChanged(item: any, stored: Pick<SourceRead, 'title' | 'abstract'>): boolean | undefined {
  try {
    const current = readSummary(item);
    return current.title !== stored.title || current.abstract !== stored.abstract;
  } catch {
    return undefined;
  }
}

function childIds(item: any, notes: boolean): number[] {
  const ids = notes ? item.getNotes() : item.getAttachments();
  if (!Array.isArray(ids)) throw new Error('Missing child list');
  return ids;
}

function childType(item: any, id: number, child: any, notes: boolean): Child['sourceType'] | undefined {
  if (!child?.key?.trim() || child.id !== id ||
      (child.libraryID != null && child.libraryID !== item.libraryID) ||
      (child.parentID !== undefined && child.parentID !== item.id) ||
      (notes && child.isNote && !child.isNote())) throw new Error('Unresolved child identity');
  if (child.deleted) return;
  if (notes) return 'note';
  if (child.attachmentLinkMode != null &&
      child.attachmentLinkMode === Zotero.Attachments?.LINK_MODE_LINKED_URL) return;
  if (child.isPDFAttachment()) return 'pdf';
  if (child.isSnapshotAttachment()) return 'html';
}

/** Check only the added source types. A missing file still represents work.
 * Unloaded children cannot establish that the new setting adds no sources. */
export function hasRequestedChildren(item: any, scope: Pick<Scope, 'mode' | 'includeChildNotes'>): boolean | undefined {
  let unresolved = false;
  for (const notes of [false, true]) {
    if (notes ? !scope.includeChildNotes : scope.mode !== 'full') continue;
    try {
      for (const id of childIds(item, notes)) {
        try {
          if (childType(item, id, Zotero.Items.get(id), notes)) return true;
        } catch { unresolved = true; }
      }
    } catch { unresolved = true; }
  }
  return unresolved ? undefined : false;
}

function bodyPrefix(title: string): string {
  // Avoid splitting an astral character at the old 200-unit boundary.
  return title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
}

/** An incomplete list cannot establish that an old attachment or note disappeared.
 * Keep the two inventories independent so a note failure cannot hide a PDF removal. */
async function observeChildren(item: any, scope: Scope, previous: PreviousSources, issues: SourceIssue[]) {
  const sources: Child[] = [];
  const removedSources: { sourceType: Child['sourceType']; key: string }[] = [];
  for (const notes of [false, true]) {
    if (notes ? !scope.includeChildNotes : scope.mode !== 'full') continue;
    const unknown: SourceIssue = { sourceType: notes ? 'note' : 'attachment', reason: 'unknown' };
    let ids: number[];
    try {
      ids = childIds(item, notes);
    } catch {
      issues.push(unknown);
      continue;
    }
    const known = new Map<string, Child['sourceType']>();
    let complete = true;
    for (const id of new Set(ids)) {
      try {
        const child = Zotero.Items.get(id) || await Zotero.Items.getAsync(id);
        const sourceType = childType(item, id, child, notes);
        if (known.has(child.key)) throw new Error('Duplicate child identity');
        if (child.deleted) continue;
        if (!sourceType) {
          const prior = previous.chunks.find(c => c.attachmentKey === child.key);
          if (prior) {
            complete = false;
            issues.push({ sourceType: prior.sourceType, key: child.key, reason: 'unknown' });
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
async function confirmsSnapshot(item: any, text: string, previous: PreviousSources): Promise<boolean> {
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
  child: Child, previous: PreviousSources, issues: SourceIssue[],
): Promise<{ pages: PageText[]; physical: boolean }> {
  const { item, sourceType, key } = child;
  let online = false;
  try {
    const exists = item.fileExists ? await item.fileExists() : true;
    online = exists === true;
    if (!online) issues.push({ sourceType, key, reason: exists === false ? 'missing' : 'unknown' });
  } catch {
    issues.push({ sourceType, key, reason: 'unreadable' });
  }
  if (sourceType === 'pdf' && online) {
    const result = await api.readPdfPages(item);
    if (result && result.attachmentKey !== key) {
      issues.push({ sourceType, key, reason: 'unknown' });
      return { pages: [], physical: false };
    }
    if (result?.failedPages.length) {
      issues.push({ sourceType, key, reason: 'unreadable', pages: result.failedPages });
    } else if (!result?.totalPages) issues.push({ sourceType, key, reason: 'unknown' });
    if (result && (result.pages.length || !result.failedPages.length)) {
      if (!result.pages.length) {
        const earlier = previous.chunks.filter(c => c.attachmentKey === key);
        const pages = [...new Set(earlier.flatMap(c => c.pageNumber ? [c.pageNumber] : []))];
        if (earlier.length) issues.push({ sourceType, key, reason: 'unverified', ...(pages.length && { pages }) });
      }
      return { pages: result.pages, physical: true };
    }
  }
  const text = (await item.attachmentText)?.trim();
  if (sourceType === 'html' && online && (!text ||
      (Zotero.Fulltext?.isFullyIndexed && !await Zotero.Fulltext.isFullyIndexed(item)) ||
      !await confirmsSnapshot(item, text, previous))) {
    issues.push({ sourceType, key, reason: 'unverified' });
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
  checkpoint?: () => Promise<void>,
): Promise<SourceRead> {
  if (scope.mode !== 'abstract' && scope.mode !== 'full') throw new Error('Unsupported indexing mode');
  const issues: SourceIssue[] = [];
  const truncatedSources: SourceLocation[] = [];
  // Corrupt vectors cannot be reused, but the original locations still establish
  // that an unexpectedly empty source needs verification before replacement.
  const stored: PreviousSources = {
    title: previous.title,
    chunks: previous.invalidVectors?.length ? [...previous.chunks, ...previous.invalidVectors] : previous.chunks,
  };
  const chunks: TextPassage[] = [];
  let title = previous.title ?? '';
  let abstract = previous.abstract;
  try {
    ({ title, abstract } = readSummary(item));
    const summary = chunkSummary(title, abstract, options);
    if (summary.wasTruncated) truncatedSources.push({ sourceType: 'summary' });
    for (const c of summary.chunks) {
      chunks.push({ sourceType: 'summary', textSource: 'summary', chunkText: c.text });
    }
  } catch {
    issues.push({ sourceType: 'summary', reason: 'unreadable' });
  }

  const { sources, removedSources } = await observeChildren(item, scope, stored, issues);
  const maxChunks = options.maxChunks ?? NUMBER_SETTINGS.maxChunksPerPaper.initial;
  let noteBudget = maxChunks;
  for (const child of sources) {
    // A long PDF read can outlive permission to read the next child note.
    if (checkpoint) await checkpoint();
    const { sourceType, key } = child;
    const issueCount = issues.length;
    try {
      if (sourceType === 'note') {
        const html = child.item.getNote();
        if (typeof html !== 'string') throw new Error('Unreadable note');
        const result = chunkNotesEx(title, [{ key, text: noteHtmlToText(html) }], { ...options, maxChunks: noteBudget });
        if (result.wasTruncated) truncatedSources.push({ sourceType, key });
        for (const c of result.chunks) {
          chunks.push({ sourceType, noteKey: key, textSource: 'note', chunkText: c.text });
        }
        noteBudget -= result.chunks.length;
        continue;
      }
      const { pages, physical } = await readAttachment(child, stored, issues);
      // Look one passage ahead so a cut inside a page can be distinguished from
      // a cut between pages. Cache text never supplies a physical location.
      const remaining = maxChunks - chunks.length;
      const result = chunkAttachmentPages(bodyPrefix(title), pages,
        { ...options, maxChunks: remaining + 1 });
      const omitted = result.chunks[remaining];
      if (omitted || result.wasTruncated) {
        const page = physical && omitted?.pageNumber;
        truncatedSources.push({ sourceType, key, ...(page && { pages: [page] }) });
      }
      for (const c of result.chunks.slice(0, remaining)) {
        chunks.push({
          sourceType, attachmentKey: key, textSource: c.type, chunkText: c.text,
          ...(physical && { pageNumber: c.pageNumber, paragraphIndex: c.paragraphIndex }),
        });
      }
    } catch {
      if (issues.length === issueCount) issues.push({ sourceType, key, reason: 'unreadable' });
    }
  }
  return {
    title, abstract, chunks, removedSources, issues, success: !issues.length,
    truncatedSources, wasTruncated: truncatedSources.length > 0,
    contentHash: await fingerprint(title, abstract, sources, chunks),
  };
}
