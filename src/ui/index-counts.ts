import type { IndexCounts } from '../core/index-counts';
import { getString } from '../utils/locale';

/** Describe the counted population, which can differ from the last write. */
export function describeCounts(counts: IndexCounts, selection = false): string {
  const scope = selection ? 'counts-selection' : counts.allLibraries ? 'counts-all' : 'counts-user';
  return [
    getString(scope), counts.modelId,
    getString(counts.mode === 'full' ? 'counts-full' : 'counts-summary'),
    getString(counts.includeChildNotes ? 'counts-withNotes' : 'counts-withoutNotes'),
    getString(counts.excludeBooks ? 'counts-withoutBooks' : 'counts-withBooks'),
  ].join(' · ');
}

export function searchAvailability(counts: IndexCounts): string {
  if (!counts.total) return getString(counts.scopeComplete ? 'counts-empty' : 'counts-unresolved');
  return getString(counts.ready ? 'counts-ready' : 'counts-notReady');
}

/** Keep pass totals separate from the current status of the selected items. */
export function formatCounts(counts: IndexCounts, selection = false): string {
  const { total, searchable, covered, pending } = counts;
  return [
    describeCounts(counts, selection),
    getString('counts-totals', { total, searchable, covered, pending }),
    searchAvailability(counts),
    counts.scopeComplete ? '' : getString('pref-incompleteScope'),
  ].filter(Boolean).join('\n');
}
