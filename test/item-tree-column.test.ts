/**
 * Unregistering the index status column.
 *
 * Zotero namespaces a plugin column's dataKey with the plugin ID before
 * storing it, and registerColumns() returns that namespaced key: verified on
 * Zotero 10.0.9, where the column is stored as
 * `zotseek\@zotero\.org-zotseek-index-status` and the plain
 * `zotseek-index-status` is unknown. Unregistering with the plain key logged
 * "Can't remove unknown option" every time the plugin was disabled, removed
 * or updated, and the column only went away because Zotero's own shutdown
 * observer removes a plugin's columns after its shutdown hook has run.
 */

import './helpers/zotero-stub';
import { installZoteroStub } from './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ItemTreeIndexColumn } from '../src/ui/item-tree-column';

// What Zotero returns: CSS.escape(`${pluginID}-${dataKey}`)
const NAMESPACED_KEY = 'zotseek\\@zotero\\.org-zotseek-index-status';

test('unregisters the column under the key Zotero returned when registering it', async () => {
  const stub = installZoteroStub({ 'zotseek.indexStatusColumn.firstShown': true });
  stub.getMainWindow = () => null;
  const unregistered: unknown[] = [];
  stub.ItemTreeManager = {
    registerColumn: () => NAMESPACED_KEY,
    unregisterColumn: (keys: unknown) => { unregistered.push(keys); },
  };

  const column = new ItemTreeIndexColumn();
  await column.register({} as any);
  await column.unregister();

  assert.deepEqual(unregistered, [NAMESPACED_KEY]);
});

test('native column settings preserve user choices and refresh every library view', async () => {
  const z = installZoteroStub();
  const calls: string[] = [];
  let settings: any = { title: { width: '170' } };
  const makeView = (name: string) => ({
    prefsId: 'main',
    async reloadColumnPrefs() { calls.push(name + ':reload'); },
    invalidateRowCache(all: boolean) { assert.equal(all, true); calls.push(name + ':rows'); },
    tree: { invalidate() { calls.push(name + ':paint'); } },
  });
  const a = makeView('a'), b = makeView('b');
  const pane = {
    libraryViews: [{ itemsView: a }, { itemsView: b }], itemsView: a,
    getItemTreeColumnPrefs() { return settings; },
    setItemTreeColumnPrefs(_: string, prefs: any) { settings = prefs; },
  };
  z.getMainWindow = () => ({ ZoteroPane: pane });
  z.getMainWindows = () => [z.getMainWindow()];
  z.ItemTreeManager = { registerColumn: () => NAMESPACED_KEY, unregisterColumn() {} };
  const column = new ItemTreeIndexColumn();
  await column.register({} as any);
  assert.deepEqual(settings, { title: { width: '170' }, [NAMESPACED_KEY]: { hidden: false } });
  settings[NAMESPACED_KEY].hidden = true;
  z.Prefs.clear('zotseek.indexStatusColumn.firstShown', true);
  await column.onViewReady(pane, b);
  assert.equal(settings[NAMESPACED_KEY].hidden, true);
  column.invalidate([1]);
  column.invalidate([2]);
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.deepEqual(calls, ['a:reload', 'a:rows', 'a:paint', 'b:rows', 'b:paint']);
  await column.unregister();
});
