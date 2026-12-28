import { installZoteroStub } from './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IndexPreferences } from '../src/ui/index-preferences';
import { MaintenancePreferences } from '../src/ui/maintenance-preferences';
import { PreferenceEvents } from '../src/ui/preferences-events';
import { initServerSection } from '../src/ui/server-preferences';
import { ServerEmbeddingClient } from '../src/core/server-embedding-client';
import { getString } from '../src/utils/locale';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function pane(...keys: string[]) {
  const elements: Record<string, any> = {};
  for (const id of keys) {
    elements[id] = Object.assign(new EventTarget(), { style: {}, value: '', checked: false });
  }
  const doc = { getElementById: (id: string) => elements[id.slice('zotseek-'.length)] || null } as Document;
  return { elements, doc, window: { document: doc } as Window };
}

test('index controls preserve preference keys, clamp delays and disable unavailable idle maintenance', () => {
  const z = installZoteroStub({ 'zotseek.minSimilarityPercent': 55 });
  const { doc, elements } = pane('pref-minSimilarity', 'pref-autoCompact', 'pref-autoIndexDelay',
    'pref-noteIndexDelay', 'autoindex-delay-row', 'noteindex-delay-row', 'pref-indexNotes', 'pref-excludeTag');
  const index = new IndexPreferences(doc, logger);
  index.init();
  index.bind(new PreferenceEvents(), () => {});
  assert.equal(elements['pref-autoCompact'].disabled, true);
  assert.equal(elements['pref-minSimilarity'].value, '55');
  assert.equal(elements['pref-noteIndexDelay'].disabled, true);
  for (const [key, input, expected] of [['noteIndexDelay', '309', 300], ['autoIndexDelay', 'bad', 1],
    ['excludeTag', '  abc ', 'abc'], ['minSimilarity', '0', 0]] as const) {
    const field = elements['pref-' + key];
    field.value = input;
    field.dispatchEvent(new Event('change'));
    assert.equal(z.prefs.get('zotseek.' + (key === 'minSimilarity' ? 'minSimilarityPercent' : key)), expected);
  }
  elements['pref-indexNotes'].checked = true;
  elements['pref-indexNotes'].dispatchEvent(new Event('command'));
  assert.equal(z.prefs.get('zotseek.indexNotes'), true);
});

test('closing and reopening the pane never duplicates a maintenance command', () => {
  const z = installZoteroStub();
  let calls = 0;
  z.ZotSeek = { indexLibrary: () => { calls++; } };
  const { window, elements } = pane('update-index');
  const first = new PreferenceEvents();
  new MaintenancePreferences(window, logger).bind(first);
  first.destroy();
  elements['update-index'].dispatchEvent(new Event('command'));
  assert.equal(calls, 0);
  new MaintenancePreferences(window, logger).bind(new PreferenceEvents());
  elements['update-index'].dispatchEvent(new Event('command'));
  assert.equal(calls, 1);
});

test('mismatch warning requires an indexed item and a different mode', async () => {
  const z = installZoteroStub({ 'zotseek.indexingMode': 'full' });
  const stats = { indexedPapers: 1, totalChunks: 3, indexedWithMode: getString('pref-abstractOnly') };
  z.ZotSeek = { getStats: async () => stats };
  const { window, elements } = pane('indexmode-warning', 'warning-current-mode');
  const maintenance = new MaintenancePreferences(window, logger);
  await maintenance.loadStatsAndCheckMismatch();
  assert.equal(elements['indexmode-warning'].style.display, 'block');
  assert.equal(elements['warning-current-mode'].textContent, getString('pref-fullPaper'));
  stats.indexedWithMode = 'Full Paper';
  await maintenance.loadStatsAndCheckMismatch();
  assert.equal(elements['indexmode-warning'].style.display, 'none');
  stats.indexedWithMode = 'Abstract Only';
  stats.indexedPapers = 0;
  await maintenance.loadStatsAndCheckMismatch();
  assert.equal(elements['indexmode-warning'].style.display, 'none');
});

test('editing the server URL invalidates an in-flight model list', async t => {
  let resolve!: (models: string[]) => void;
  t.mock.method(ServerEmbeddingClient.prototype, 'listModels', () =>
    new Promise<string[]>(done => { resolve = done; }));
  const { doc, elements } = pane('server-test', 'server-url', 'server-status', 'server-add');
  initServerSection(doc, new PreferenceEvents());
  elements['server-url'].value = 'http://127.0.0.1:8080';
  elements['server-test'].dispatchEvent(new Event('command'));
  elements['server-url'].value = 'http://127.0.0.1:8081';
  elements['server-url'].dispatchEvent(new Event('input'));
  resolve(['old-model']);
  await new Promise(done => setImmediate(done));
  assert.equal(elements['server-status'].textContent, '');
  assert.equal(elements['server-add'].disabled, true);
});
