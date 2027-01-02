/** Evidence for the current repair window only. Never persist text, errors or per-source state. */
import type { Passage } from './index-rows-v34';
import type { Snapshot } from './index-store-v34';
import type { WriteResult } from './index-write-v34';
import type { SourceIssue, SourceLocation, SourceRead } from './sources-v34';
import { emptyRepairSummary } from './index-integrity';

type Finding = SourceIssue['reason'] | 'history' | 'missingPassage' | 'damagedPassage' | 'changed'
  | 'invalidVector' | 'rebuiltVector' | 'embedding' | 'limited' | 'removed' | 'concurrent' | 'reduction' | 'retained' | 'partial';

export interface RepairFinding {
  libraryKey: string;
  itemKey: string;
  reason: Finding;
  source?: SourceLocation;
}

export function repairReport() {
  return {
    ...emptyRepairSummary(), findings: [] as RepairFinding[],
    incompleteAccess: false, excluded: 0, pending: 0, deferred: 0, limited: 0,
  };
}
export type RepairReport = ReturnType<typeof repairReport>;

type Origin = Pick<Passage, 'sourceType' | 'attachmentKey' | 'noteKey' | 'pageNumber'>;
function origin(p: Origin): SourceLocation {
  return { sourceType: p.sourceType, key: p.attachmentKey ?? p.noteKey, pages: p.pageNumber ? [p.pageNumber] : undefined };
}

// Compare the multiplicity of each passage including its navigation fields.
// A missing page must not make all subsequent pages look damaged.
function signature(p: Omit<Passage, 'embedding'>) {
  return JSON.stringify([p.sourceType, p.attachmentKey, p.noteKey, p.textSource, p.chunkText,
    p.pageNumber, p.paragraphIndex, p.startChar, p.endChar, p.bbox]);
}

function differences(before: Snapshot, read: SourceRead) {
  const remaining = new Map<string, number>();
  for (const p of before.chunks) {
    const key = signature(p);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  return read.chunks.filter(p => {
    const key = signature(p);
    const count = remaining.get(key);
    if (!count) return true;
    remaining.set(key, count - 1);
    return false;
  });
}

/** Only committed outcomes count as repairs. A source may be both limited and in retry. */
export function recordVerification(
  report: RepairReport, before: Snapshot, read: SourceRead, failed: SourceRead['chunks'], result: WriteResult,
) {
  const { libraryKey, itemKey } = before;
  const seen = new Set<string>();
  function add(reason: Finding, source?: SourceLocation) {
    const key = JSON.stringify([reason, source?.sourceType, source?.key, source?.pages]);
    if (seen.has(key)) return;
    seen.add(key);
    report.findings.push({ libraryKey, itemKey, reason, source });
  }
  if (result.outcome === 'deferred') {
    report.deferred++;
    add('reduction');
    return;
  }
  if (result.pending) {
    report.pending++;
    add('concurrent');
  }
  if (read.wasTruncated) {
    report.limited++;
    for (const source of read.truncatedSources) add('limited', source);
  }
  if (result.outcome === 'unchanged') {
    report.untouched++;
    return;
  }

  // A new combination, an empty result without live evidence, and an incident
  // on a previous read tell us nothing about which child failed in the past.
  if (!before.hasHistory || (before.indexedAt && !before.chunks.length && !before.invalidVectors?.length && !before.covered)) add('history');
  for (const p of before.invalidVectors ?? []) {
    const restored = result.outcome === 'success' && read.chunks.some(c => c.sourceType === p.sourceType &&
      c.attachmentKey === p.attachmentKey && c.noteKey === p.noteKey && c.pageNumber === p.pageNumber);
    if (restored || result.outcome === 'retry') add(restored ? 'rebuiltVector' : 'invalidVector', origin(p));
  }
  for (const removed of read.removedSources) add('removed', removed);
  if (result.outcome === 'retry') {
    report.retryLater++;
    if (read.issues.length) report.skippedUnreadable++;
    for (const issue of read.issues) add(issue.reason, issue);
    for (const p of failed) add('embedding', origin(p));
    if (before.indexedAt) {
      report.keptUnreachable++;
      add('retained');
    } else if (result.inserted || before.chunks.length) add('partial');
    return;
  }

  report.repaired++;
  const changed = before.contentHash !== null && read.contentHash !== before.contentHash;
  if (changed) report.reasons['content-changed']++;
  const count = before.chunks.length + (before.invalidVectors?.length ?? 0);
  if (count !== read.chunks.length) report.reasons['chunk-count-differs']++;
  const different = differences(before, read);
  if (changed && (before.title !== read.title || before.abstract !== read.abstract)) add('changed', { sourceType: 'summary' });
  if (changed && !different.length && !read.removedSources.length) add('changed');
  if (before.contentHash === null) return;
  const missing = count < read.chunks.length;
  for (const p of different) {
    if (!changed && before.invalidVectors?.some(v => v.sourceType === p.sourceType &&
      v.attachmentKey === p.attachmentKey && v.noteKey === p.noteKey && v.pageNumber === p.pageNumber)) continue;
    add(changed ? 'changed' : missing ? 'missingPassage' : 'damagedPassage', origin(p));
  }
  if (!changed && !different.length && count > read.chunks.length) add('damagedPassage');
}
