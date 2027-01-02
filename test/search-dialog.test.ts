import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { version } from '../manifest.json';
import { buildSync } from 'esbuild';
import type { QueryOptions, SearchAPI } from '../src/core/search-service';
import { installAccessibleItems } from './helpers/accessible-items';
import type { ZoteroStub } from './helpers/zotero-stub';

// Exercise the actual bundles with a private host, clock and table.
// Holding responses lets each test choose the order without sleeping.
function bundle(entry: string) {
  return buildSync({
    entryPoints: ['src/ui/' + entry + '.ts'], platform: 'browser', bundle: true,
    format: 'cjs', write: false, external: ['./results-table'],
  }).outputFiles[0].text;
}
const dialog = bundle('search-dialog-vtable');
const opener = bundle('search-dialog-with-vtable');
const similar = bundle('similar-documents-dialog');
const similarOpener = bundle('similar-documents-wrapper');
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const busy = () => Object.assign(new Error('index busy'), { name: 'SearchBusyError' });

class Control extends EventTarget {
  value = '';
  textContent = '';
  disabled = false;
  style = {display: ''};
  focus() {}
  setAttribute(key: string, value: string) {
    if (key === 'value') this.value = value;
    if (key === 'disabled') this.disabled = true;
  }
  removeAttribute(key: string) { if (key === 'disabled') this.disabled = false; }
  send(type: string, key?: string) {
    this.dispatchEvent(Object.assign(new Event(type), {key}));
  }
}

function fixture() {
  const elements = new Map<string, Control>();
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, new Control());
    return elements.get(id)!;
  }
  const input = (n = 1) => element('zotseek-query-' + n);
  const timers = new Map<number, { run: () => void; ms: number }>();
  let nextTimer = 0;
  const win = Object.assign(new EventTarget(), {
    closed: false, arguments: [] as unknown[], focus() {},
    document: Object.assign(new EventTarget(), { getElementById: element }),
    setTimeout(run: () => void, ms: number) {
      timers.set(++nextTimer, {run, ms});
      return nextTimer;
    },
    clearTimeout(id: number) { timers.delete(id); },
  });
  const calls: {queries: string[]; options: QueryOptions; finish(title?: string, itemId?: number): void; fail(error?: Error): void}[] = [];
  type SimilarOptions = NonNullable<Parameters<SearchAPI['findSimilar']>[1]>;
  const similarCalls: {itemId: number; options: SimilarOptions; finish(title?: string): void; fail(error: Error): void}[] = [];
  const prefs = new Map<string, unknown>();
  const api = {
    searchRevision: () => prefs.get('revision') ?? 'current',
    searchQueries: (queries: string[], options: QueryOptions) => new Promise((resolve, reject) => {
      calls.push({
        queries: Array.from(queries), options,
        finish(title, itemId = 1) {
          const rows = title ? [{itemId, itemKey: 'ITEM0001', title, source: 'semantic'}] : [];
          resolve({raw: rows, results: rows});
        },
        fail(error = new Error('offline')) { reject(error); },
      });
    }),
    searchPreferences: () => ({ topK: 12, minSimilarity: 0.4 }),
    findSimilar: (itemId: number, options: SimilarOptions) => new Promise((resolve, reject) => {
      similarCalls.push({
        itemId, options, fail: reject,
        finish(title) { resolve(title ? [{itemId: 8, libraryKey: 'user', itemKey: 'TARGET08', title}] : []); },
      });
    }),
  };
  const rendered: string[] = [];
  let visible = '';
  let renderGate: Promise<void> | undefined;
  class Table {
    async init() {}
    async render() {}
    async clear() { visible = ''; }
    async setResults(rows: {title: string}[]) { await this.setHybridResults(rows); }
    selectIndex() {}
    async setHybridResults(rows: {title: string}[]) {
      visible = rows[0]?.title || '';
      if (visible) rendered.push(visible);
      await renderGate;
    }
    setQueryTerms() {}
    setGranularity() {}
    destroy() {}
  }
  const ids = new Map([['2/ITEM0001', 1], ['2/SOURCE07', 7], ['1/TARGET08', 8]]);
  const local: ZoteroStub = { prefs, debugLog: [], Libraries: {}, Items: {} };
  installAccessibleItems(local, ids);
  let hasGroup = true;
  type Observer = {notify(event: string, type: string): void};
  const observers = new Set<Observer>();
  const scope = {
    AbortController,
    window: win, document: win.document, Components: {utils: {isDeadWrapper: () => false}},
    Zotero: {
      ...local,
      Groups: {get: (id: number) => hasGroup && local.Groups.get(id)},
      Libraries: {
        ...local.Libraries,
        getAll: () => hasGroup ? local.Libraries.getAll() : [local.Libraries.get(1)],
      },
      Notifier: {
        registerObserver(observer: Observer) { observers.add(observer); return observer; },
        unregisterObserver(observer: Observer) { observers.delete(observer); },
      },
      ZotSeek: {api},
      Prefs: {get: (k: string) => prefs.get(k), set: (k: string, value: unknown) => prefs.set(k, value)},
      getMainWindow: () => ({
        openDialog(url: string, _name: string, _spec: string, args: unknown) {
          const dialogName = _name === '' ? 'similarDocumentsDialog' : 'searchDialogVTable';
          assert.equal(url, `chrome://zotseek/content/dialogs/${version}/${dialogName}.xhtml`);
          win.arguments = [args];
          return win;
        },
      }),
    },
    require(name: string) { assert.equal(name, './results-table'); return {SearchResultsTable: Table}; },
  };
  const load = (source: string) => runInNewContext(source + '\nmodule.exports', {...scope, module: {exports: {}}});
  const owner = load(opener).searchDialogWithVTable;
  const view = load(dialog).zotseekDialogVTable;
  const fire = async () => {
    for (const [id, timer] of [...timers]) {
      timers.delete(id);
      timer.run();
    }
    await flush();
  };
  return {
    calls, similarCalls, rendered, element, input, timers, fire, win, owner, view, ids, observers,
    leaveGroup(notify = false) {
      hasGroup = false;
      if (notify) for (const o of observers) o.notify('delete', 'group');
    },
    init: async () => { await view.init(win); await flush(); },
    startSimilar() {
      load(similarOpener).similarDocumentsWrapper.open({
        ...local.Items.get(7), getDisplayTitle: () => 'Example article',
      });
      return load(similar).similarDocumentsDialog.init(win);
    },
    unload() { win.dispatchEvent(new Event('unload')); },
    type(value: string, n = 1) { input(n).value = value; input(n).send('input'); },
    enter(n = 1) { input(n).send('keypress', 'Enter'); },
    gate(promise: Promise<void>) { renderGate = promise; },
    revise() { prefs.set('revision', 'updated'); },
    visible: () => visible,
    status: () => element('zotseek-status-text').textContent,
    similarStatus: () => element('similar-documents-status-text').value,
    history: () => JSON.parse(String(prefs.get('zotseek.searchHistory') || '[]')),
  };
}

test('a replacement cancels the retry before debounce and only the active search can report a busy index', async () => {
  const d = fixture();
  await d.init();
  d.type('Alpha'); await d.fire();
  const first = d.calls[0];
  first.options.onRetry!();
  assert.equal(d.status(), 'zotseek-search-retrying');
  d.enter();
  assert.equal(first.options.signal?.aborted, false, 'identical request is still running');
  d.type('Beta');
  assert.equal(first.options.signal?.aborted, true);
  first.options.onRetry!();
  first.fail(busy());
  await flush();
  assert.equal(d.status(), 'zotseek-search-searchingMoment');
  await d.fire();
  const second = d.calls[1];
  assert.equal(second.options.signal?.aborted, false);
  second.options.onRetry!();
  assert.equal(d.status(), 'zotseek-search-retrying');
  second.fail(busy());
  await flush();
  second.options.onRetry!();
  assert.equal(d.status(), 'zotseek-search-indexBusy');
  assert.equal(d.element('zotseek-btn').disabled, false);
  assert.deepEqual(d.history(), []);
  d.enter();
  d.calls[2].finish('Recovered');
  await flush();
  assert.deepEqual(d.rendered, ['Recovered']);
});

test('unloading the search window aborts an active request and suppresses late feedback', async () => {
  const d = fixture();
  await d.init();
  d.type('Alpha'); await d.fire();
  const before = d.status();
  d.unload();
  const call = d.calls[0];
  assert.equal(call.options.signal?.aborted, true);
  call.options.onRetry!();
  call.fail(busy());
  await flush();
  assert.equal(d.status(), before);
});

test('Find Similar reports retries, distinguishes a busy index from no matches and cancels on unload', async () => {
  for (const outcome of ['unload', 'busy', 'empty', 'found'] as const) {
    const d = fixture();
    const done = d.startSimilar();
    await flush();
    const call = d.similarCalls[0];
    assert.equal(call.itemId, 7);
    assert.equal(call.options.topK, 12);
    assert.equal(call.options.minSimilarity, 0.4);
    assert.equal(call.options.signal?.aborted, false);
    const before = d.similarStatus();
    if (outcome === 'unload') {
      d.unload();
      assert.equal(call.options.signal?.aborted, true);
    }
    call.options.onRetry!();
    assert.equal(d.similarStatus(), outcome === 'unload' ? before : 'zotseek-search-retrying');
    if (outcome === 'empty') call.finish();
    else if (outcome === 'busy') call.fail(busy());
    else call.finish('Related article');
    await done;
    call.options.onRetry!();
    assert.equal(d.similarStatus(), {
      unload: before, busy: 'zotseek-search-indexBusy',
      empty: 'zotseek-similar-noResults', found: 'zotseek-similar-found',
    }[outcome]);
    assert.deepEqual(d.rendered, outcome === 'found' ? ['Related article'] : []);
  }
});

test('only the last ready query runs after a slow search, including during debounce', async () => {
  const d = fixture();
  await d.init();
  d.type('Alpha');
  assert.equal([...d.timers.values()][0].ms, 500);
  await d.fire();
  d.type('Beta');
  await d.fire();
  d.type('Gamma');
  d.calls[0].finish('old');
  await flush();
  assert.deepEqual(d.rendered, []);
  assert.deepEqual(d.history(), []);
  assert.equal(d.calls.length, 1, 'Gamma still has its own delay');
  await d.fire();
  assert.deepEqual(d.calls.map(c => c.queries), [['Alpha'], ['Gamma']]);
  d.calls[1].finish('current');
  await flush();
  assert.deepEqual(d.rendered, ['current']);
  assert.deepEqual(d.history(), ['Gamma']);
});

test('queued Enter, Search and option changes collapse to one snapshot after a stale error', async () => {
  const d = fixture();
  await d.init();
  d.type('Alpha'); d.enter();
  await flush();
  d.type('Beta'); d.element('zotseek-btn').send('click');
  d.element('zotseek-add-query-btn').send('click');
  d.type('Gamma', 2); d.enter(2);
  d.view.setSearchMode('keyword');
  void d.view.setGranularity('location');
  const op = d.element('query-combine-operator');
  op.value = 'or'; op.send('command');
  await flush();
  assert.equal(d.calls.length, 1);
  assert.equal(d.timers.size, 0);
  d.calls[0].fail();
  await flush();
  assert.equal(d.calls.length, 2);
  assert.deepEqual(d.calls[1].queries, ['Beta', 'Gamma']);
  assert.equal(d.calls[1].options.mode, 'keyword');
  assert.equal(d.calls[1].options.returnAllChunks, true);
  assert.equal(d.calls[1].options.operator, 'or');
  d.calls[1].finish('new match');
  await flush();
  assert.equal(d.visible(), 'new match');
  assert.deepEqual(d.history(), ['Beta']);
  assert.equal(d.element('zotseek-btn').disabled, false);
});

test('history records completed empty searches and skips failures and short primary fields', async () => {
  const d = fixture();
  await d.init();
  d.type('  Alpha  '); await d.fire();
  d.calls[0].fail();
  await flush();
  assert.deepEqual(d.history(), []);
  d.enter();
  d.calls[1].finish();
  await flush();
  assert.deepEqual(d.history(), ['Alpha']);
  d.element('zotseek-add-query-btn').send('click');
  d.type('ab'); d.type('Beta', 2); await d.fire();
  assert.deepEqual(d.calls[2].queries, ['Beta']);
  d.calls[2].finish('secondary');
  await flush();
  assert.deepEqual(d.history(), ['Alpha']);
});

test('repeating a displayed query rechecks scope even if a library loaded without a new revision', async () => {
  const d = fixture();
  await d.init();
  d.type('Alpha'); await d.fire();
  d.calls[0].finish('first');
  await flush();
  d.enter();
  assert.equal(d.visible(), '');
  d.calls[1].finish('more libraries ready');
  await flush();
  assert.equal(d.visible(), 'more libraries ready');
  d.revise();
  d.enter();
  assert.equal(d.visible(), '');
  d.calls[2].finish('updated');
  await flush();
  assert.equal(d.visible(), 'updated');
  assert.deepEqual(d.history(), ['Alpha']);
});

test('a rejoined group with a new item ID invalidates the displayed ranking before reactivation', async () => {
  const d = fixture();
  await d.init();
  d.type('Alpha'); await d.fire();
  d.calls[0].finish('Old ID');
  await flush();
  d.ids.set('2/ITEM0001', 91);
  d.win.dispatchEvent(new Event('activate'));
  assert.equal(d.visible(), '');
  d.enter();
  d.calls[1].finish('Current ID', 91);
  await flush();
  assert.equal(d.visible(), 'Current ID');
  assert.deepEqual(d.history(), ['Alpha']);
});

test('a group lost during rendering cannot restore the status, history or actions', async () => {
  const d = fixture();
  await d.init();
  let release!: () => void;
  d.gate(new Promise<void>(resolve => { release = resolve; }));
  d.type('Alpha'); await d.fire();
  d.calls[0].finish('Group article');
  await flush();
  d.leaveGroup(true);
  release();
  await flush();
  assert.equal(d.visible(), '');
  assert.equal(d.status(), 'zotseek-search-notLocal');
  assert.deepEqual(d.history(), []);
  assert.equal(d.element('zotseek-save-collection-btn').disabled, true);
});

test('open result windows discard lost group rows even without an index revision', async () => {
  for (const action of ['notify', 'raise', 'activate', 'export'] as const) {
    const d = fixture();
    d.owner.open();
    await d.init();
    d.type('Alpha'); await d.fire();
    d.calls[0].finish('Group article');
    await flush();
    assert.equal(d.visible(), 'Group article');
    d.leaveGroup(action === 'notify');
    if (action === 'raise') d.owner.open();
    if (action === 'activate') d.win.dispatchEvent(new Event('activate'));
    if (action === 'export') d.element('zotseek-save-collection-btn').send('command');
    assert.equal(d.visible(), '', action);
    assert.equal(d.element('zotseek-save-collection-btn').disabled, true);
    assert.equal(d.calls.length, 1);
    d.unload();
    assert.equal(d.observers.size, 0);
  }
});

test('Find Similar checks the source before showing its title and drops a stale ranking', async () => {
  for (const phase of ['launch', 'request', 'source', 'candidate'] as const) {
    const d = fixture();
    if (phase === 'launch') d.leaveGroup();
    const done = d.startSimilar();
    await flush();
    if (phase === 'launch') {
      assert.equal(d.similarCalls.length, 0);
    } else {
      assert.match(d.element('similar-documents-source-text').value, /Example article/);
      if (phase === 'request') d.leaveGroup(true);
      d.similarCalls[0].finish('Related article');
    }
    await done;
    if (phase === 'source' || phase === 'candidate') {
      assert.equal(d.visible(), 'Related article');
      if (phase === 'source') d.leaveGroup();
      else d.ids.delete('1/TARGET08');
      d.win.dispatchEvent(new Event('activate'));
    }
    if (phase !== 'candidate') assert.equal(d.element('similar-documents-source-text').value, '');
    assert.equal(d.visible(), '', phase);
    assert.equal(d.element('similar-documents-save-collection-btn').disabled, true);
    d.unload();
    assert.equal(d.observers.size, 0);
  }
});

test('empty or too-short input invalidates running and queued work, including errors', async () => {
  for (const text of ['', 'ab']) {
    const d = fixture();
    await d.init();
    d.type('Alpha'); await d.fire();
    d.type('Beta'); await d.fire();
    d.type(text);
    if (text) d.calls[0].fail();
    else d.calls[0].finish('stale');
    await d.fire();
    assert.equal(d.calls.length, 1);
    assert.deepEqual(d.history(), []);
    assert.deepEqual(d.rendered, []);
    assert.equal(d.status(), '');
    assert.equal(d.element('zotseek-save-collection-btn').disabled, true);
    assert.equal(d.element('zotseek-open-btn').disabled, true);
  }
});

test('a reader selection replaces the query and its exclusion in the same window', async () => {
  const d = fixture();
  d.owner.open('Wetland restoration', 10);
  await d.init(); await d.fire();
  assert.equal(d.calls[0].options.excludeItemId, 10);
  d.calls[0].finish('second paper');
  await flush();
  d.owner.open();
  assert.equal(d.visible(), 'second paper');
  assert.equal(d.calls.length, 1);
  d.element('zotseek-add-query-btn').send('click');
  d.type('extra term', 2);
  d.owner.open('Sorne floodplain', 20);
  await d.fire();
  assert.equal(d.input().value, 'Sorne floodplain');
  assert.deepEqual(d.calls[1].queries, ['Sorne floodplain']);
  assert.equal(d.calls[1].options.excludeItemId, 20);
  d.owner.open('Sorne floodplain', 30);
  d.calls[1].finish('obsolete');
  await flush();
  assert.equal(d.calls[2].options.excludeItemId, 30);
  d.calls[2].finish('first paper');
  await flush();
  assert.deepEqual(d.rendered, ['second paper', 'first paper']);
  d.type('typed query'); d.enter();
  await flush();
  assert.equal(d.calls[3].options.excludeItemId, undefined);
});

test('a second selection during dialog initialization replaces the first', async () => {
  const d = fixture();
  d.owner.open('first selection', 10);
  d.owner.open('second selection', 20);
  await d.init(); await d.fire();
  assert.deepEqual(d.calls.map(c => c.queries), [['second selection']]);
  assert.equal(d.calls[0].options.excludeItemId, 20);
});

test('clearing during a table render prevents late status, history and collection actions', async () => {
  const d = fixture();
  await d.init();
  let release!: () => void;
  d.gate(new Promise<void>(resolve => { release = resolve; }));
  d.type('Alpha'); await d.fire();
  d.calls[0].finish('Alpha match');
  await flush();
  d.type(''); release();
  await flush();
  assert.equal(d.status(), '');
  assert.equal(d.visible(), '');
  assert.deepEqual(d.history(), []);
  assert.equal(d.element('zotseek-save-collection-btn').disabled, true);
});

test('closing a dialog discards both the late result and the delayed replacement', async () => {
  const d = fixture();
  await d.init();
  d.type('Alpha'); await d.fire();
  d.type('Beta');
  d.win.closed = true;
  d.view.cleanup();
  d.calls[0].finish('old');
  await d.fire();
  assert.deepEqual(d.rendered, []);
  assert.deepEqual(d.history(), []);
  assert.equal(d.calls.length, 1);
});
