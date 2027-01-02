import { installZoteroStub } from './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { IndexCounts } from '../src/core/index-counts';
import { getActiveModelId } from '../src/core/model-registry';
import { formatCounts } from '../src/ui/index-counts';
import { IndexPreferences } from '../src/ui/index-preferences';
import { MaintenancePreferences } from '../src/ui/maintenance-preferences';
import { PreferenceEvents } from '../src/ui/preferences-events';

// Expose Fluent arguments to the tests, independently of the user's language.
(globalThis as any).Localization = class {
  formatMessagesSync(messages: { id: string; args?: object }[]) {
    return messages.map(({ id, args }) => ({ value: id + (args ? JSON.stringify(args) : '') }));
  }
};

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const base: IndexCounts = {
  modelId: getActiveModelId(), mode: 'full', includeChildNotes: false, allLibraries: false,
  excludeBooks: true, scopeComplete: true, total: 5, searchable: 2, covered: 1, pending: 2, ready: true, remaining: 1,
};

function pane(read: () => Promise<IndexCounts>) {
  const z = installZoteroStub();
  const fields = new Map<string, any>();
  const xhtml = readFileSync('content/preferences.xhtml', 'utf8');
  for (const [, id] of xhtml.matchAll(/id="zotseek-([^"]+)"/g)) {
    fields.set(id, Object.assign(new EventTarget(), { style: {}, value: '' }));
  }
  const field = (id: string) => fields.get(id);
  const document = { getElementById: (id: string) => field(id.slice(8)) } as Document;
  const window = { document } as Window;
  const events = new PreferenceEvents();
  const maintenance = new MaintenancePreferences(window, logger, read);
  maintenance.bind(events);
  z.ZotSeek = { getStats: async () => ({ indexedPapers: 12, totalChunks: 45, scopeComplete: true }) };
  return { z, document, events, maintenance, field, text: (name: string) => field(name).textContent };
}

test('#231 preferences separate local storage, scoped totals and eligible model work', async t => {
  let fills = 0, reads = 0;
  const { maintenance, text, z, field } = pane(async () => {
    reads++;
    return { ...base, scopeComplete: !!fills, remaining: fills ? 0 : 1 };
  });
  const prompts: string[] = [];
  const previous = (globalThis as any).Services;
  t.after(() => { (globalThis as any).Services = previous; });
  (globalThis as any).Services = { prompt: { confirm(_: unknown, title: string, message: string) {
    prompts.push(message);
    return false;
  } } };
  z.ZotSeek.api = { reindexForActiveModel: async () => { fills++; await maintenance.loadStats(); } };
  await Promise.all([maintenance.loadStats(), maintenance.loadStats(base.modelId)]);
  assert.equal(reads, 1, 'the switch prompt uses the read already started when the writer became idle');
  assert.deepEqual(['total','searchable','covered','pending'].map(key => text('count-' + key)), ['5','2','1','2']);
  assert.equal(text('count-ready'), 'zotseek-counts-ready');
  assert.match(text('count-scope'), /incompleteScope/);
  assert.equal(text('stat-scope'), '');
  assert.deepEqual([text('stat-papers'), text('stat-chunks')], ['12', '45']);
  assert.match(text('model-fill'), /"count":1/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /model-fillPrompt\{"count":1\}/);
  assert.match(prompts[0], /incompleteScope/);
  assert.equal(fills, 0);
  const button = field('model-fill');
  button.dispatchEvent(new Event('click'));
  button.dispatchEvent(new Event('click'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fills, 1);
  assert.equal(reads, 2);
  assert.equal(button.hidden, true);
  assert.match(text('model-work'), /model-noWork/);
  assert.equal(text('count-pending'), '2');
});

test('N5, N2, an empty library and a temporarily unresolved scope give different status messages', () => {
  const one = { ...base, total: 1, covered: 0, searchable: 1, pending: 1 };
  const selection = formatCounts(one, true);
  assert.match(selection, /counts-selection/);
  assert.doesNotMatch(selection, /counts-user|counts-all/);
  assert.match(selection, /counts-ready/);
  assert.match(selection, /"searchable":1,"covered":0,"pending":1/);
  const empty = { ...one, searchable: 0, ready: false, pending: 0 };
  const verified = formatCounts({ ...empty, covered: 1, mode: 'abstract', includeChildNotes: true });
  assert.match(verified, /counts-user.*counts-summary.*counts-withNotes.*counts-withoutBooks/);
  assert.match(verified, /counts-notReady/);
  assert.match(formatCounts({ ...empty, total: 0 }), /counts-empty/);
  const unresolved = formatCounts({ ...empty, total: 0, scopeComplete: false, allLibraries: true });
  assert.match(unresolved, /counts-all.*counts-full.*counts-withoutNotes/);
  assert.match(unresolved, /counts-unresolved/);
  assert.match(unresolved, /incompleteScope/);
  assert.doesNotMatch(unresolved, /counts-empty/);
});

test('a late read cannot overwrite the next request, start a model prompt or change a closed pane', async () => {
  const pending: Array<(counts: IndexCounts) => void> = [];
  const { maintenance, text } = pane(() => new Promise(resolve => pending.push(resolve)));
  const first = maintenance.loadStats(base.modelId);
  const second = maintenance.loadStats();
  pending[1]({ ...base, total: 8, includeChildNotes: true });
  await second;
  pending[0](base);
  await first;
  assert.equal(text('count-total'), '8');
  assert.match(text('count-request'), /counts-withNotes/);
  const last = maintenance.loadStats(base.modelId);
  maintenance.destroy();
  pending[2](base);
  await last;
  assert.equal(text('count-total'), '–');
});

test('a failed recount clears old figures and never claims the scope is empty', async () => {
  let fail = false;
  const { maintenance, text, field } = pane(async () => {
    if (fail) throw new Error('library unavailable');
    return base;
  });
  await maintenance.loadStats();
  fail = true;
  await maintenance.loadStats();
  assert.equal(text('count-ready'), 'zotseek-counts-unavailable');
  assert.equal(text('count-pending'), '–');
  assert.equal(field('model-fill').hidden, true);
  assert.equal(text('stat-papers'), '12');
});

test('model work remains available after a busy writer and a cancelled attempt', async () => {
  const { maintenance, z, field, text } = pane(async () => base);
  z.ZotSeek.indexing = true;
  await maintenance.loadStats();
  const button = field('model-fill');
  assert.equal(button.disabled, true);
  z.ZotSeek.indexing = false;
  await maintenance.loadStats();
  z.ZotSeek.api = { reindexForActiveModel: async () => {} };
  button.dispatchEvent(new Event('click'));
  assert.equal(button.disabled, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(button.disabled, false);
  assert.match(text('model-fill'), /"count":1/);
  assert.equal(text('count-pending'), '2');
});

test('scope, book filter, exclusion tag, notes and mode changes request a fresh count', () => {
  const { document, events, field } = pane(async () => base);
  let refreshed = 0;
  new IndexPreferences(document, logger).bind(events, () => { refreshed++; });
  field('pref-indexScope').selectedItem = { value: 'all' };
  field('pref-indexingMode').selectedItem = { value: 'abstract' };
  // The host implements the visible mode cards. Only the menu matters here.
  for (const mode of ['abstract','full']) {
    field('mode-' + mode + '-card').classList = { add() {}, remove() {} };
    field('mode-' + mode + '-radio').appendChild = () => {};
  }
  document.createElement = () => ({ style: {} } as HTMLElement);
  for (const key of ['indexScope', 'excludeBooks', 'indexNotes', 'indexingMode', 'excludeTag']) {
    field('pref-' + key).dispatchEvent(new Event(key === 'excludeTag' ? 'change' : 'command'));
  }
  assert.equal(refreshed, 5);
});
