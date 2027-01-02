import { barrier, fixture } from './helpers/store-shutdown';
import type { ZoteroStub } from './helpers/zotero-stub';
import { sqlite } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { bootstrapScope } from './helpers/bootstrap';
import { VectorStoreSQLite } from '../src/core/vector-store-sqlite';
import { PluginLifecycle } from '../src/plugin-lifecycle';
import { IndexingEngine, PENDING_INDEX_SCOPE } from './helpers/v33/indexing-engine';
import { checkAndOfferResume } from '../src/core/indexing-resume';
import { runBulkIndex } from '../src/ui/bulk-index-controller';
import { closeProgressWindows } from '../src/utils/stable-progress';
import { autoIndexManager } from '../src/core/auto-index-manager';
import { removeOwnedIndex } from '../src/core/index-schema';
import { getActiveModelId } from '../src/core/model-registry';
import type { IVectorStore } from '../src/core/storage-factory';
import { PerWindowUI } from '../src/ui/per-window-ui';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const bootstrap = readFileSync('bootstrap.js', 'utf8');

test('disable while Zotero is initializing prevents even loading the bundle', async () => {
  const wait = barrier();
  const z = { debug() {}, initializationPromise: wait.wait(), ZotSeek: undefined };
  const hooks = runInNewContext(bootstrap + '\n({ startup, shutdown })', { Zotero: z, APP_SHUTDOWN: 2, ADDON_ENABLE: 3 });
  const start = hooks.startup({}, 3);
  await hooks.shutdown({}, 4);
  wait.release();
  await start;
  assert.equal(z.ZotSeek, undefined);
});

test('a late enable callback cannot start an already disabled add-on', async () => {
  const calls: string[] = [];
  const hooks = runInNewContext(bootstrap + '\n({ startup, shutdown })', {
    Zotero: { debug() {}, initializationPromise: Promise.resolve() },
    ADDON_ENABLE: 3, APP_SHUTDOWN: 2,
    ChromeUtils: { importESModule: () => ({ AddonManager: {
      async getAddonByID(id: string) { calls.push(id); return { isActive: false, userDisabled: true }; },
    } }) },
  });
  await hooks.shutdown({}, 4);
  await hooks.startup({ id: 'test' }, 3);
  assert.deepEqual(calls, ['test']);
});

test('uninstall does not remove a file while a slow transaction finishes', async () => {
  const wait = barrier();
  const events: string[] = [];
  const hooks = runInNewContext(bootstrap + '\n({ shutdown, uninstall })', {
    instance: { hooks: { onShutdown: async () => ({ indexClosed: wait.wait() }) } },
    APP_SHUTDOWN: 2, ADDON_UNINSTALL: 6, Zotero: { logError: assert.fail, debug() {} },
    Services: { prefs: { getChildList: () => [] } },
    ZotSeekIndex: { removeOwnedIndex() { events.push('removed'); } },
  });
  await hooks.shutdown({}, 4);
  const deleting = hooks.uninstall({}, 6);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  wait.release();
  await deleting;
  assert.deepEqual(events, ['removed']);
});

test('uninstall from a fresh scope waits for a preceding disable to release the index', async () => {
  const cleanup = barrier(), index = barrier();
  const instance = { hooks: { onShutdown: async () => {
    await cleanup.wait();
    return { indexClosed: index.wait() };
  } } };
  const z = { ZotSeek: instance, logError: assert.fail, debug() {} };
  const events: string[] = [];
  function scope(current?: typeof instance) {
    return runInNewContext(bootstrap + '\n({ shutdown, uninstall })', {
      instance: current, Zotero: z, APP_SHUTDOWN: 2, ADDON_DISABLE: 4, ADDON_UNINSTALL: 6,
      Services: { prefs: { getChildList: () => [] } },
      ZotSeekIndex: { removeOwnedIndex() { events.push('removed'); } },
    });
  }
  const stop = scope(instance).shutdown({}, 4);
  await cleanup.entered;
  const removing = scope().uninstall({}, 6);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(z.ZotSeek, undefined);
  assert.deepEqual(events, []);
  cleanup.release();
  await index.entered;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  index.release();
  await Promise.all([stop, removing]);
  assert.deepEqual(events, ['removed']);
});

function plugin(z: ZoteroStub, engine: IndexingEngine, store: IVectorStore, hold = '', closeTimeoutMs?: number) {
  const calls: string[] = [];
  const wait = barrier();
  const step = async (name: string) => {
    calls.push(name);
    if (hold === name) await wait.wait();
  };
  const win = { ZoteroPane: {}, document: { readyState: 'complete' } };
  z.getMainWindows = () => [win];
  z.getMainWindow = () => win;
  z.uiReadyPromise = step('ui');
  z.prefs.set('zotseek.mcpServer.enabled', true);
  z.Server = { Endpoints: {} };
  let lastObserver = (_value: boolean) => {};
  z.Prefs.registerObserver = (key: string, callback: (value: boolean) => void) => {
    calls.push('observe ' + key);
    if (key === 'zotseek.mcpServer.enabled') lastObserver = callback;
    return Symbol(key);
  };
  z.Prefs.unregisterObserver = (key: symbol) => calls.push('forget ' + key.description);
  z.Reader = {
    registerEventListener: (name: string) => calls.push('listen ' + name),
    unregisterEventListener: (name: string) => calls.push('unlisten ' + name),
  };
  z.HTTP = { request: async () => { await step('reader'); return { response: '' }; } };
  z.ItemTreeManager = {
    registerColumn() { calls.push('column'); return 'key'; },
    unregisterColumn() { calls.push('remove column'); },
  };
  z.DB.onIdle = () => calls.push('idle');
  const lifecycle = new PluginLifecycle({
    info: () => null, logger,
    windowUI: new PerWindowUI(() => { calls.push('ui start'); return () => calls.push('ui stop'); }),
    registerMenus() { calls.push('menu'); return () => calls.push('remove menu'); },
    store: () => store, ready: async () => { await step('ready'); return store; },
    initializeCore: () => step('core'),
    registerCleanup() { calls.push('cleanup'); },
    unregisterCleanup() {
      calls.push('remove cleanup');
      if (hold === 'missing observer') throw Error('Observer already removed');
    },
    registerPreferences() { calls.push('preferences'); },
    startAutoIndex() { calls.push('auto'); },
    resume: () => step('resume'), offerRepair: () => step('repair'), repairFailed: assert.fail,
  }, engine, closeTimeoutMs);
  return { lifecycle, calls, wait, notify: () => lastObserver(true) };
}

for (const stage of ['ui', 'core', 'reader', 'ready']) {
  test('shutdown during ' + stage + ' leaves no late registration or HTTP route', async t => {
    const { z, store } = fixture(t);
    const { lifecycle, calls, wait } = plugin(z, new IndexingEngine(), store, stage);
    const start = lifecycle.start();
    await wait.entered;
    const registered = ['reader', 'ready'].includes(stage);
    assert.equal(Object.keys(z.Server.Endpoints).length, registered ? 5 : 0);
    const stop = lifecycle.stop();
    assert.equal(lifecycle.stop(), stop);
    await stop;
    assert.deepEqual(z.Server.Endpoints, {});
    assert.equal(calls.includes('cleanup'), registered);
    for (const action of ['remove menu', 'ui stop', 'forget zotseek.mcpServer.enabled', 'unlisten renderToolbar']) {
      assert.equal(calls.filter(s => s === action).length, Number(registered), action);
    }
    const atStop = [...calls];
    wait.release();
    await start;
    await lifecycle.start();
    assert.deepEqual(calls, atStop);
    assert.deepEqual(z.Server.Endpoints, {});
  });
}

test('a fresh instance registers once and only unregisters its own routes', async t => {
  const { z, store } = fixture(t);
  const { lifecycle, calls } = plugin(z, new IndexingEngine(), store);
  await Promise.all([lifecycle.start(), lifecycle.start()]);
  const paths = Object.keys(z.Server.Endpoints);
  assert.equal(paths.length, 5);
  for (const action of ['core', 'cleanup', 'preferences', 'menu', 'ui start', 'auto', 'idle', 'column',
    'listen renderToolbar', 'observe zotseek.mcpServer.enabled']) {
    assert.equal(calls.filter(s => s === action).length, 1, action);
  }
  z.Server.Endpoints[paths[0]] = 'another handler';
  await lifecycle.stop();
  await lifecycle.stop();
  assert.deepEqual(z.Server.Endpoints, { [paths[0]]: 'another handler' });
  for (const action of ['remove cleanup', 'remove menu', 'remove column', 'ui stop']) {
    assert.equal(calls.filter(s => s === action).length, 1, action);
  }
});

test('a missing observer does not strand menus, routes or the store', async t => {
  const { z, store, attached } = fixture(t);
  await store.init();
  const { lifecycle, calls, notify } = plugin(z, new IndexingEngine(), store, 'missing observer');
  await lifecycle.start();
  await lifecycle.stop();
  notify();
  assert.equal(attached(), false);
  assert.deepEqual(z.Server.Endpoints, {});
  assert.ok(calls.includes('unlisten renderToolbar'));
  assert.ok(calls.includes('remove menu'));
});

test('a late note lookup cannot repopulate the automatic queue', async t => {
  const { z, store } = fixture(t);
  const gate = barrier();
  let notify!: (event: string, type: string, ids: number[]) => Promise<void>;
  z.Notifier = {
    registerObserver(observer: { notify: typeof notify }) { notify = observer.notify; return 'notes'; },
    unregisterObserver(id: string) { assert.equal(id, 'notes'); },
  };
  z.Items.getAsync = async (id: number) => {
    if (id === 2) return { id, libraryID: 1, parentID: 1, isNote: () => true };
    await gate.wait();
    return { id, libraryID: 1, getDisplayTitle: () => 'Sample', getTags: () => [],
      isAttachment: () => false, isNote: () => false, isRegularItem: () => true };
  };
  const { lifecycle } = plugin(z, new IndexingEngine(), store);
  z.prefs.set('zotseek.autoIndex', true);
  z.prefs.set('zotseek.indexNotes', true);
  autoIndexManager.start();
  const note = notify('modify', 'item', [2]);
  await gate.entered;
  await lifecycle.stop();
  gate.release();
  await note;
  assert.deepEqual(autoIndexManager.getStatus(), { running: false, pending: 0, waiting: 0 });
});

test('disable has a deadline but never detaches during a slow transaction', async t => {
  const { z, store, hooks, attached } = fixture(t);
  await store.init();
  const { lifecycle } = plugin(z, new IndexingEngine(), store, '', 5);
  const gate = barrier();
  hooks.commit = gate.wait;
  const writing = store.clear();
  await gate.entered;
  const { indexClosed } = await lifecycle.stop();
  assert.equal(store.isReady(), false);
  assert.equal(attached(), true);
  gate.release();
  await Promise.all([writing, indexClosed]);
  assert.equal(attached(), false);
});

for (const uninstall of [false, true]) {
  for (const heldRequest of [3, 13]) {
    const action = uninstall ? 'uninstall' : 'disable';
    test(action + ' during embedding ' + heldRequest + ' of 25 prevents late writes', async t => {
      const { z, store, path, attached } = fixture(t);
      const waiting = barrier();
      const modelId = getActiveModelId();
      const items = Array.from({ length: 25 }, (_, i) => ({
        id: i + 1, key: 'TEST' + String(i).padStart(4, '0'), libraryID: 1,
        isAttachment: () => false, isNote: () => false,
      }));
      z.Libraries.get = () => ({ libraryType: 'user' });
      z.Items.get = (id: number) => items[id - 1];
      let requests = 0, stops = 0, deferred = 0, committed = 0;
      const engine = new IndexingEngine({
        async init() {}, shutdown() { stops++; }, async setModel() {},
        getModelId: () => modelId, isServerBacked: () => false,
        async embed() {
          if (++requests === heldRequest) await waiting.wait();
          return { embedding: [1, 0], modelId, processingTimeMs: 1 };
        },
        async embedDocuments() { throw Error('unexpected server call'); },
      }, {
        async extractChunksFromItems(batch) {
          return batch.map(item => ({
            itemId: item.id, itemKey: item.key, libraryId: 1, title: item.key,
            abstract: null, wasTruncated: false, pagesIndexed: 0, pagesTotal: 0,
            contentHash: 'synthetic', chunks: [{ index: 0, type: 'summary' as const, text: item.key }],
          }));
        },
      });
      const { lifecycle } = plugin(z, engine, store);
      await lifecycle.start();
      const job = engine.auto(items, async batch => {
        await engine.process(store, logger, batch, modelId, { kind: 'auto', mode: 'abstract' },
          ids => { committed += ids.length; });
      });
      await Promise.race([waiting.entered, job.then(() => assert.fail('embedding never blocked'))]);
      const rows = heldRequest === 3 ? 0 : 10;
      assert.equal(await store.getCount(), rows);
      const late = async () => { deferred++; };
      await engine.auto(items, late);
      await engine.cleanup(late);
      await lifecycle.stop();
      assert.equal(stops, 1);
      assert.equal(attached(), false);
      assert.equal(existsSync(path), true);
      if (uninstall) {
        await removeOwnedIndex();
        assert.equal(existsSync(path), false);
      }
      waiting.release();
      await assert.rejects(job, /shutdown/);
      await assert.rejects(engine.run(late), /shutdown/);
      await engine.auto(items, late);
      await engine.cleanup(late);
      assert.equal(engine.busy, false);
      assert.equal(deferred, 0);
      assert.equal(committed, rows);
      assert.equal(requests, heldRequest);
      assert.equal(attached(), false);
      assert.equal(existsSync(path), !uninstall);
      if (!uninstall) {
        const saved = new sqlite.DatabaseSync(path);
        try {
          assert.equal(saved.prepare('SELECT count(*) AS n FROM chunks').all()[0].n, rows);
          assert.equal(saved.prepare('PRAGMA integrity_check').all()[0].integrity_check, 'ok');
        } finally { saved.close(); }
      }
    });
  }
}

for (const readers of [1, 3]) {
  test('a timed-out disable releases its attachment before restart with ' + readers + ' readers', async t => {
    const { z, store, hooks, attached } = fixture(t);
    z.getMainWindow = () => null;
    const gate = barrier();
    const { lifecycle } = plugin(z, new IndexingEngine(), store, '', 5);
    const old = bootstrapScope(z, () => ({
      setInfo() {}, hooks: { onStartup: () => store.init(), onShutdown: () => lifecycle.stop() },
    }));
    const replacement = new VectorStoreSQLite();
    const next = bootstrapScope(z, () => {
      assert.equal(attached(), false);
      return {
        setInfo() {},
        hooks: { onStartup: () => replacement.init(), onShutdown: () => replacement.shutdown() },
      };
    });
    await old.start(1);
    hooks.commit = gate.wait;
    const writing = store.clear();
    await gate.entered;
    await old.stop();
    // The host callback returns before the bounded store shutdown ends.
    assert.ok((await lifecycle.stop()).indexClosed);
    assert.equal(z.ZotSeek, undefined);
    assert.ok(attached());
    const starting = next.start(7);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(z.ZotSeek, undefined);
    gate.release();
    await Promise.all([writing, starting]);
    assert.ok(attached());
    const read = () => replacement.getIndexStatusByIdentity([{ libraryKey: 'user', itemKey: 'TEST0001' }]);
    await Promise.all(Array.from({ length: readers }, read));
    await replacement.setMetadata('test', 'written');
    assert.equal(await replacement.getMetadata('test'), 'written');
    await next.stop();
    await z.zotseekIndexGeneration?.pluginClosed;
    assert.equal(attached(), false);
  });
}

for (const action of ['quit', 'upgrade', 'disable', 'cancel', 'finish']) {
  test(action + ' during a scoped run persists the correct work across restart', async t => {
    const { z, store } = fixture(t);
    const gate = barrier();
    const model = getActiveModelId();
    let batches = 0;
    const pipeline = {
      async init() {}, async setModel() {}, getModelId: () => model, isServerBacked: () => true,
      async embedDocuments(texts: string[]) {
        if (++batches === 2) await gate.wait();
        return texts.map(() => [1, 0]);
      },
      async embed(): Promise<never> { throw Error('unexpected worker call'); },
    };
    const engine = new IndexingEngine(pipeline);
    const { lifecycle } = plugin(z, engine, store);
    const saved: unknown[] = [];
    const globals = globalThis as any;
    globals.Services = { prefs: { savePrefFile() { saved.push(z.prefs.get(PENDING_INDEX_SCOPE)); } } };
    t.after(() => { delete globals.Services; });
    const items = Array.from({ length: 26 }, (_, i) => ({
      id: i + 1, key: 'TEST' + String(i).padStart(4, '0'), libraryID: 1,
      getDisplayTitle: () => 'Test ' + i, getField: () => '', getTags: () => [],
      isAttachment: () => false, isNote: () => false, isRegularItem: () => true,
    }));
    z.Libraries.get = () => ({ libraryType: 'user' });
    z.Libraries.userLibraryID = 1;
    z.Items.get = (id: number) => items[id - 1];
    z.prefs.set('zotseek.indexingMode', 'abstract');
    const host = bootstrapScope(z, () => ({
      setInfo() {}, hooks: {
        onStartup: () => store.init(), onShutdown: () => lifecycle.stop(), onAppQuit: () => lifecycle.onAppQuit(),
      },
    }));
    await host.start();
    assert.equal(host.observerCount(), 1);
    const scope = { type: 'library' as const, libraryId: 1 };
    const ctx = { ready: async () => store, logger, invalidate() {} };
    const job = runBulkIndex(ctx, items, scope, false, engine);
    await Promise.race([gate.entered, job.then(() => assert.fail('second batch never started'))]);
    assert.deepEqual(saved, [JSON.stringify(scope)]);
    assert.equal(await store.getCount(), 10);
    if (action === 'quit') {
      host.quit();
      assert.equal(engine.stopped, true);
      await host.stop(2);
    }
    if (action === 'disable' || action === 'upgrade') await host.stop(action === 'upgrade' ? 7 : 4);
    if (action === 'cancel') closeProgressWindows();
    gate.release();
    const interrupted = action !== 'finish' && action !== 'cancel';
    if (interrupted) await assert.rejects(job, /shutdown/);
    else {
      assert.equal((await job).status, action === 'finish' ? 'completed' : 'cancelled');
      await host.stop();
    }
    assert.equal(host.observerCount(), 0);
    if (action === 'quit') assert.equal(store.isReady(), false);
    assert.deepEqual(saved, interrupted ? [JSON.stringify(scope)] : [JSON.stringify(scope), undefined]);

    const replacement = new VectorStoreSQLite();
    await replacement.init();
    assert.equal(await replacement.getCount(), action === 'finish' ? 26 : 10);
    const ready = async () => replacement;
    let prompts = 0;
    await checkAndOfferResume({
      ready, logger, confirm() { prompts++; return true; },
      api: { getLibraryItems: async (): Promise<any[]> => items, getAllLibraryItems: assert.fail, getCollectionItems: assert.fail },
      backfill: () => assert.fail('unexpected backfill'), repair: assert.fail,
      async index(remaining, pending) {
        // Resume rechecks the full request. The writer skips the committed checkpoint.
        assert.deepEqual(remaining, items);
        assert.deepEqual(pending, scope);
        const resumed = await runBulkIndex({ ...ctx, ready }, remaining, pending, false, new IndexingEngine(pipeline));
        assert.equal(resumed.status, 'completed');
        if (resumed.status === 'completed') assert.equal(resumed.recorded, 16);
      },
    });
    assert.equal(prompts, Number(interrupted));
    assert.deepEqual(saved, [JSON.stringify(scope), undefined]);
    assert.equal(await replacement.getCount(), action === 'cancel' ? 10 : 26);
    await replacement.shutdown();
  });
}
