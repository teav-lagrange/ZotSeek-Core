import { installZoteroStub } from './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IndexPreferences } from '../src/ui/index-preferences';
import { MaintenancePreferences } from '../src/ui/maintenance-preferences';
import { PreferenceEvents } from '../src/ui/preferences-events';
import { readFileSync } from 'node:fs';
import { ServerEmbeddingClient } from '../src/core/server-embedding-client';
import { getServerModelEntries } from '../src/core/model-registry';
import { initServerSection } from '../src/ui/server-preferences';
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

test('index controls preserve preference keys, clamp delays and keep automatic compaction available', () => {
  const z = installZoteroStub({ 'zotseek.minSimilarityPercent': 55 });
  const { doc, elements } = pane('pref-minSimilarity', 'pref-autoCompact', 'pref-autoIndexDelay',
    'pref-noteIndexDelay', 'autoindex-delay-row', 'noteindex-delay-row', 'pref-indexNotes', 'pref-excludeTag');
  const index = new IndexPreferences(doc, logger);
  index.init();
  index.bind(new PreferenceEvents(), () => {});
  assert.equal(elements['pref-autoCompact'].checked, true);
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
  const { window, elements } = pane('indexmode-warning', 'warning-description');
  const maintenance = new MaintenancePreferences(window, logger);
  await maintenance.loadStatsAndCheckMismatch();
  assert.equal(elements['indexmode-warning'].style.display, 'block');
  assert.equal(elements['warning-description'].textContent, getString('pref-indexModeMismatchDesc', { indexedMode: getString('pref-abstractOnly'), currentMode: getString('pref-fullPaper') }));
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
  const list = () => new Promise<string[]>(done => { resolve = done; });
  const { doc, elements } = pane('server-test', 'server-url', 'server-status', 'server-add');
  initServerSection(doc, new PreferenceEvents(), () => ({ listModels: list, probe: async () => 0 }));
  elements['server-url'].value = 'http://127.0.0.1:8080';
  elements['server-test'].dispatchEvent(new Event('command'));
  elements['server-url'].value = 'http://127.0.0.1:8081';
  elements['server-url'].dispatchEvent(new Event('input'));
  resolve(['old-model']);
  await new Promise(done => setImmediate(done));
  assert.equal(elements['server-status'].textContent, '');
  assert.equal(elements['server-add'].disabled, true);
});

function serverPane(send: typeof fetch) {
  const z = installZoteroStub();
  const { doc, elements } = pane('server-test', 'server-url', 'server-status', 'server-add',
    'server-apiKey', 'server-model-row', 'server-model-menu', 'server-advanced');
  const el = (name: string) => elements['server-' + name];
  el('url').value = 'http://localhost:1234';
  el('model-menu').querySelector = () => null;
  el('model-menu').selectedItem = { getAttribute: () => 'fixture/model' };
  initServerSection(doc, new PreferenceEvents(), config => new ServerEmbeddingClient(config, send));
  const command = async (name: string) => {
    el(name).dispatchEvent(new Event('command'));
    await new Promise(resolve => setImmediate(resolve));
  };
  const edit = (name: string, value: string) => {
    el(name).value = value;
    el(name).dispatchEvent(new Event('input'));
  };
  return { el, command, edit, z };
}

test('the password field is available before discovery and stays usable after a 401', async () => {
  const xhtml = readFileSync('content/preferences.xhtml', 'utf8');
  const form = xhtml.slice(xhtml.indexOf('id="zotseek-server-url"'), xhtml.indexOf('id="zotseek-server-model-row"'));
  assert.match(form, /<html:input type="password"[^>]+id="zotseek-server-apiKey"/);
  const calls: string[] = [];
  const { el, command, edit, z } = serverPane(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const token = new Headers(init?.headers).get('authorization');
    calls.push(path);
    if (token !== 'Bearer synthetic-token') return new Response('Unauthorized', {status:401});
    assert.equal(init?.redirect, 'error');
    return Response.json({data: path === '/v1/models' ? [{ id:'fixture/model' }] : [{embedding:[0,1]}]});
  });
  await command('test');
  assert.equal(el('status').textContent, getString('server-auth', { status: 401 }));
  assert.equal(el('add').disabled, true);
  edit('apiKey', 'synthetic-token');
  await command('test');
  await command('model-menu');
  assert.equal(el('add').disabled, false);
  assert.deepEqual(getServerModelEntries(), []);
  await command('add');
  assert.deepEqual(calls, ['/v1/models','/v1/models','/v1/embeddings']);
  assert.equal(getServerModelEntries()[0].apiKey, 'synthetic-token');
  assert.equal(getServerModelEntries()[0].dimensions, 2);
  assert.doesNotMatch(z.debugLog.join(' ') + el('status').textContent, /synthetic-token/);
  edit('url', 'http://localhost:4000');
  assert.equal(el('apiKey').value, '');
  assert.equal(el('add').disabled, true);
});

test('public discovery needs no key and changing credentials invalidates the probe', async () => {
  const headers: Array<string | null> = [];
  const { command, edit, el } = serverPane(async (url, init) => {
    headers.push(new Headers(init?.headers).get('authorization'));
    return Response.json({data: String(url).endsWith('/models') ? [{id:'fixture/model'}] : [{embedding:[1]}]});
  });
  await command('test');
  await command('model-menu');
  assert.equal(el('add').disabled, false);
  edit('apiKey', 'changed');
  await command('add');
  assert.equal(el('add').disabled, true);
  assert.equal(el('model-row').style.display, 'none');
  assert.deepEqual(getServerModelEntries(), []);
  edit('url', 'https://example.invalid');
  edit('apiKey', 'synthetic-token');
  await command('test');
  assert.match(el('status').textContent, /127\.0\.0\.1/);
  assert.deepEqual(headers, [null,null]);
});

test('agent access depends on the HTTP listener independently of Zotero library API access', () => {
  for (const libraryAPI of [true, false]) {
    for (const port of [undefined, 23127]) {
      const z = installZoteroStub({ 'zotseek.mcpServer.enabled': true, 'httpServer.localAPI.enabled': libraryAPI });
      z.Server = { port };
      const { doc, elements } = pane('mcpserver-info', 'mcpserver-warning', 'mcpserver-command');
      new IndexPreferences(doc, logger).init();
      assert.equal(elements['mcpserver-warning'].style.display, port ? 'none' : 'block');
      assert.equal(elements['mcpserver-info'].style.display, port ? 'block' : 'none');
      if (port) assert.match(elements['mcpserver-command'].textContent, /localhost:23127\/zotseek\/mcp/);
      assert.equal(z.prefs.get('httpServer.localAPI.enabled'), libraryAPI);
    }
  }
  for (const file of ['content/preferences.xhtml', 'locale/en-US/zotseek.ftl']) {
    const text = readFileSync(file, 'utf8');
    assert.match(text, /mcpServerWarning.*HTTP.*Enable and Restart/);
    assert.doesNotMatch(text, /Allow other applications on this computer/);
  }
});

test('a stopped Zotero HTTP server leaves the rest of the preferences available', () => {
  const z = installZoteroStub({'zotseek.mcpServer.enabled':true});
  z.Server = { get port() { throw Error('Server not initialized'); } };
  const { doc, elements } = pane('mcpserver-info','mcpserver-warning','pref-indexNotes');
  const index = new IndexPreferences(doc, logger);
  index.init();
  index.bind(new PreferenceEvents(), () => {});
  assert.equal(elements['mcpserver-warning'].style.display, 'block');
  assert.equal(elements['mcpserver-info'].style.display, 'none');
  elements['pref-indexNotes'].checked = true;
  elements['pref-indexNotes'].dispatchEvent(new Event('command'));
  assert.equal(z.prefs.get('zotseek.indexNotes'),true);
});

test('numeric controls preserve both limits, clamp outliers and restore the saved value on empty input', () => {
  const z = installZoteroStub();
  const paneSource = readFileSync('content/preferences.xhtml', 'utf8');
  for (const [id, min, max, initial] of [
    ['maxTokens', 200, 8000, 2000], ['maxChunksPerPaper', 1, 200, 100],
    ['topK', 5, 100, 20], ['minSimilarity', 0, 100, 30],
  ] as const) {
    const key = 'zotseek.' + (id === 'minSimilarity' ? 'minSimilarityPercent' : id);
    const input = 'pref-' + id;
    const markup = paneSource.split(' id="zotseek-' + input + '"')[1].split('/>')[0];
    assert.ok(markup.includes(`min="${min}" max="${max}"`));
    const { doc, elements } = pane(input);
    const index = new IndexPreferences(doc, logger);
    index.init();
    index.bind(new PreferenceEvents(), () => {});
    const field = elements[input];
    assert.equal(field.value, String(initial));
    for (const [value, expected] of [[max, max], [min, min], [max + 1, max], [min - 1, min],
      [initial, initial], ['', initial], ['invalid', initial]]) {
      field.value = String(value);
      field.dispatchEvent(new Event('change'));
      assert.equal(z.prefs.get(key), expected, key);
      assert.equal(field.value, String(expected));
      const reopened = pane(input);
      new IndexPreferences(reopened.doc, logger).init();
      assert.equal(reopened.elements[input].value, String(expected));
    }
  }
});

test('an empty exclusion tag survives closing and reopening the pane', () => {
  const z = installZoteroStub();
  const { doc, elements } = pane('pref-excludeTag');
  const index = new IndexPreferences(doc, logger);
  const events = new PreferenceEvents();
  index.init();
  index.bind(events, () => {});
  const field = elements['pref-excludeTag'];
  assert.equal(field.value, 'zotseek-exclude');
  field.value = '   ';
  field.dispatchEvent(new Event('change'));
  events.destroy();
  assert.equal(z.prefs.get('zotseek.excludeTag'), '');
  const reopened = pane('pref-excludeTag');
  new IndexPreferences(reopened.doc, logger).init();
  assert.equal(reopened.elements['pref-excludeTag'].value, '');
});
