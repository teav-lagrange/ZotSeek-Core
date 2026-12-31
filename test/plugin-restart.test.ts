import { barrier, fixture } from './helpers/store-shutdown';
import { bootstrapScope } from './helpers/bootstrap';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const turn = () => new Promise(resolve => setImmediate(resolve));

for (const enableFirst of [false, true]) {
  test('Zotero keeps the new Fluent resources when enable begins ' +
      (enableFirst ? 'before' : 'after') + ' the disable callback', async t => {
    const { z } = fixture(t);
    z.getMainWindow = () => null;
    const gate = barrier();
    const locales = new Map([['test', 'old'], ['other', 'unrelated']]);
    const starts: (string | undefined)[] = [];
    const host = bootstrapScope(z, () => ({
      setInfo() {},
      hooks: {
        onStartup() { starts.push(locales.get('test')); },
        async onShutdown() { await gate.wait(); },
      },
    }));
    await host.start(1);
    // Zotero 11 plugins.js unregisters locales by ID after shutdown returns.
    // onEnabling reads the FTL files asynchronously before calling startup.
    async function enable() {
      await turn();
      locales.set('test', 'new');
      await host.start(3);
    }
    const early = enableFirst && enable();
    const stopped = host.stop().then(() => { locales.delete('test'); });
    const started = early || enable();
    await gate.entered;
    await turn();
    assert.deepEqual(starts, ['old']);
    gate.release();
    await Promise.all([stopped, started]);
    assert.deepEqual(starts, ['old', 'new']);
    assert.equal(locales.get('test'), 'new');
    assert.equal(locales.get('other'), 'unrelated');
    await host.stop();
  });
}

for (const upgrade of [false, true]) {
  for (const overlap of [false, true]) {
    const action = upgrade ? 'upgrade' : 're-enable';
    test((overlap ? 'overlapping ' : 'sequential ') + action + ' leaves one usable instance', async t => {
      const { z } = fixture(t);
      z.getMainWindow = () => null;
      const gate = barrier();
      const menus = new Set<number>();
      let starts = 0;
      function load() {
        const id = ++starts;
        return {
          setInfo() {},
          command: () => menus.has(id),
          hooks: {
            async onStartup() { menus.add(id); },
            async onShutdown() { await gate.wait(); menus.delete(id); },
          },
        };
      }
      const old = bootstrapScope(z, load);
      const next = upgrade ? bootstrapScope(z, load) : old;
      await old.start(1);
      const stop = old.stop(upgrade ? 7 : 4);
      await gate.entered;
      if (!overlap) { gate.release(); await stop; }
      const start = next.start(upgrade ? 7 : 3);
      await turn();
      if (overlap) assert.equal(starts, 1);
      gate.release();
      await Promise.all([start, stop]);
      assert.equal(starts, 2);
      assert.deepEqual([...menus], [2]);
      assert.equal(z.ZotSeek.command(), true);
      assert.equal(z.zotseekIndexGeneration.pluginClosed, undefined);
      assert.equal(z.debugLog.some(s => s.includes('already registered')), false);
      await next.stop();
      assert.equal(menus.size, 0);
    });
  }
}

for (const action of ['disable', 'foreign registration']) {
  test(action + ' while waiting for shutdown prevents a stale startup', async t => {
    const { z } = fixture(t);
    z.getMainWindow = () => null;
    const gate = barrier();
    const old = bootstrapScope(z, () => ({
      setInfo() {}, hooks: { onStartup() {}, onShutdown: gate.wait },
    }));
    const next = bootstrapScope(z, () => assert.fail('unexpected load'));
    await old.start(1);
    const stop = old.stop(7);
    await gate.entered;
    const starting = next.start(7);
    await turn();
    const foreign = { command: () => true };
    if (action === 'disable') await next.stop();
    else z.ZotSeek = foreign;
    gate.release();
    await Promise.all([starting, stop]);
    assert.equal(z.ZotSeek, action === 'disable' ? undefined : foreign);
  });
}

test('a rejected close blocks later startup callbacks in the same Zotero session', async t => {
  const { z } = fixture(t);
  z.getMainWindow = () => null;
  const closing = barrier();
  const old = bootstrapScope(z, () => ({
    setInfo() {}, hooks: { onStartup() {}, onShutdown: async () => ({
      indexClosed: closing.wait().then(() => { throw Error('detach refused'); }),
    }) },
  }));
  let starts = 0;
  const next = bootstrapScope(z, () => {
    starts++;
    return { setInfo() {}, hooks: { onStartup() {}, onShutdown() {} } };
  });
  await old.start(1);
  await old.stop();
  const starting = next.start(7).catch(() => {});
  await turn();
  closing.release();
  await starting;
  await next.start(7).catch(() => {});
  assert.equal(starts, 0);
  assert.equal(z.ZotSeek, undefined);
});
