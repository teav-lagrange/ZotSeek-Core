import { installZoteroStub } from './helpers/zotero-stub';
import { installAccessibleItems } from './helpers/accessible-items';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseRepair, showRepairReport } from '../src/ui/repair-dialog';
import { repairReport } from '../src/core/repair-diagnostics';
import type { StableProgressWindow } from '../src/utils/stable-progress';

const request = Object.freeze({ modelId: 'active', dimensions: 2, mode: 'abstract' as const,
  includeChildNotes: true, limits: Object.freeze({ maxChunks: 100 }) });

test('T117 the repair buttons confirm either mode without enabling notes or changing preferences', t => {
  const z = installZoteroStub();
  z.getMainWindow = () => ({});
  let choice = 2, notes = false;
  const dialog: any[][] = [];
  const previous = (globalThis as any).Services;
  t.after(() => { (globalThis as any).Services = previous; });
  (globalThis as any).Services = { prompt: { confirmEx(...args: any[]) {
    dialog.push(args);
    args[8].value = notes;
    return choice;
  } } };
  const estimate = { count: 1, minutes: 1, hours: 0 };
  const full = chooseRepair(request, true, true, estimate)!;
  assert.equal(full.mode, 'full');
  assert.equal(full.includeChildNotes, false);
  assert.equal(request.mode, 'abstract');
  assert.equal(request.includeChildNotes, true);
  assert.ok(Object.isFrozen(full));
  assert.deepEqual(dialog[0].slice(4, 8), ['zotseek-repair-summary', null, 'zotseek-repair-full', 'zotseek-repair-notes']);
  assert.match(dialog[0][2], /repair-selected/);
  notes = true;
  choice = 0;
  assert.equal(chooseRepair(full, false, false, estimate)?.includeChildNotes, false);
  assert.equal(dialog[1][7], null);
  assert.match(dialog[1][2], /repair-entire/);
  assert.match(dialog[1][2], /repair-incompleteScope/);
  choice = 1;
  assert.equal(chooseRepair(request, false, true, estimate), null);
  assert.equal(z.prefs.size, 0);
});

test('the repair report shows the request, suppresses inaccessible keys and keeps warnings open', () => {
  const z = installZoteroStub();
  installAccessibleItems(z, new Map());
  const summary = repairReport();
  summary.findings.push({ libraryKey: 'group:42', itemKey: 'HIDDEN01', reason: 'unreadable',
    source: { sourceType: 'pdf', key: 'PRIVATE1', pages: [3] } });
  const lines: string[] = [];
  let close: boolean | undefined;
  const progress = {
    addLine: (line: string) => lines.push(line),
    setHeadline: (line: string) => lines.push(line),
    complete: (_: string, value: boolean) => { close = value; },
  } as unknown as StableProgressWindow;
  showRepairReport(progress, request, summary, '3s');
  assert.equal(lines[0], 'zotseek-indexing-repairScope');
  assert.equal(lines.at(-1), 'zotseek-repair-incomplete');
  assert.doesNotMatch(lines.join(' '), /HIDDEN01|PRIVATE1/);
  assert.equal(close, false);
});
