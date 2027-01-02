import { describeRequest, type FrozenRequest } from '../core/indexing-v34';
import type { RepairReport } from '../core/repair-diagnostics';
import { resolveItemAccess } from '../core/item-access';
import { itemTitle } from '../utils/item-metadata';
import { getString } from '../utils/locale';
import type { StableProgressWindow } from '../utils/stable-progress';

declare const Services: any;
declare const Zotero: any;

/** T117. The two action buttons explicitly pick the mode for this run only. */
export function chooseRepair(
  current: FrozenRequest, selected: boolean, complete: boolean,
  estimate: { count: number; hours: number; minutes: number },
): FrozenRequest | null {
  const ps = Services.prompt;
  const flags = ps.BUTTON_POS_0 * ps.BUTTON_TITLE_IS_STRING + ps.BUTTON_POS_1 * ps.BUTTON_TITLE_CANCEL +
    ps.BUTTON_POS_2 * ps.BUTTON_TITLE_IS_STRING + ps.BUTTON_POS_0_DEFAULT;
  const notes = { value: current.includeChildNotes };
  const full = current.mode === 'full';
  const label = (isFull: boolean) => getString(isFull ? 'repair-full' : 'repair-summary');
  const message = [
    getString(selected ? 'repair-selected' : 'repair-entire'),
    getString('repair-model', { model: current.modelId }),
    complete ? '' : getString('repair-incompleteScope'),
    current.includeChildNotes ? '' : getString('repair-notesOff'),
    getString('repair-confirmMsg', estimate),
  ].filter(Boolean).join('\n\n');
  const choice = ps.confirmEx(Zotero.getMainWindow(), getString('repair-title'), message,
    flags, label(full), null, label(!full), current.includeChildNotes ? getString('repair-notes') : null, notes);
  if (choice !== 0 && choice !== 2) return null;
  return Object.freeze({ ...current, mode: (choice === 0) === full ? 'full' : 'abstract',
    includeChildNotes: current.includeChildNotes && notes.value });
}

/** Resolve labels only for items that are still accessible. Keep all details in this window. */
export function showRepairReport(
  progress: StableProgressWindow, request: FrozenRequest, report: RepairReport, duration: string, counts?: string,
) {
  const { checked, repaired, retryLater, skippedMissing, excluded, pending, deferred } = report;
  let incomplete = report.incompleteAccess || !!(retryLater || skippedMissing || excluded || pending || deferred);
  if (!counts) progress.addLine(describeRequest(request));
  progress.addLine(getString('repair-summaryChecked', { checked, repaired }));
  progress.addLine(getString('repair-summaryChunks', { embedded: report.chunksEmbedded, reused: report.chunksReused }));
  if (counts) progress.addLine(counts);
  if (report.incompleteAccess || skippedMissing) progress.addLine(getString('repair-incompleteScope'), 'warning');
  if (excluded) progress.addLine(getString('repair-excluded', { count: excluded }));
  if (retryLater) progress.addLine(getString('repair-summaryRetry', { retry: retryLater }), 'warning');
  const lines: string[] = [];
  let previous = '';
  for (const finding of report.findings) {
    const { libraryKey, itemKey, source, reason } = finding;
    const id = libraryKey + '/' + itemKey;
    if (previous !== id) {
      const access = resolveItemAccess(finding);
      if (access.state !== 'ready') { incomplete = true; continue; }
      previous = id;
      const title = itemTitle(Zotero.Items.get(access.itemId));
      lines.push('', `${title} (${id})`);
    }
    const pages = source?.pages?.length ? getString('repair-pages', { pages: source.pages.join(', ') }) : '';
    lines.push([source && getString('indexing-source-' + source.sourceType), source?.key, pages,
      getString('repair-detail-' + reason)].filter(Boolean).join(' · '));
  }
  if (lines.length) progress.addLine(lines.join('\n'));
  progress.addLine(getString('indexing-completeDuration', { duration }));
  const headline = getString(incomplete ? 'repair-incomplete' : 'repair-complete');
  progress.setHeadline(headline);
  progress.complete(headline, !incomplete && !lines.length);
}
