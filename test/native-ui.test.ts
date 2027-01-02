import { installZoteroStub } from './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolbarButton } from '../src/ui/toolbar-button';
import { registerMenus } from '../src/ui/native-menus';

test('native commands use their own menu context and unregister once', async () => {
  const targets = new Map<string, any[]>();
  const removed: string[] = [];
  const seen: any[] = [];
  const stop = registerMenus({
    registerMenu({ target, menus }: any) { targets.set(target, menus); return target; },
    unregisterMenu(id) { removed.push(id); },
  }, {
    search(win) { seen.push(win); },
    async similar(items, win) { seen.push(items, win); },
    async indexSelected(items) { seen.push(items); },
    async indexCollection(collections) { seen.push(collections); },
    async updateLibrary() {}, async backfillNotes() {}, async repairIndex(items) { seen.push(items); }, async remove() {},
  });
  assert.equal(targets.size, 3);
  const win = {};
  const ctx = { menuElem: { ownerDocument: { defaultView: win } }, items: [7, 9],
    collectionTreeRows: [1, 2].map(ref => ({ isCollection: () => true, ref })),
    setVisible(v: boolean) { seen.push(v); },
  };
  const [similar, submenu] = targets.get('main/library/item')!;
  const [collections] = targets.get('main/library/collection')!;
  await similar.onCommand({}, ctx);
  await submenu.menus[1].onCommand({}, ctx);
  await submenu.menus.find((m: any) => m.l10nID === 'zotseek-menu-repairSelected').onCommand({}, ctx);
  await submenu.menus.find((m: any) => m.l10nID === 'zotseek-menu-repairIndex').onCommand({}, ctx);
  ctx.items.length = 0;
  collections.onShowing({}, ctx);
  await collections.menus[1].onCommand({}, ctx);
  collections.onShowing({}, { ...ctx, collectionTreeRows: [] });
  assert.deepEqual(seen, [[7,9], win, [7,9], [7,9], undefined, true, [1,2], false]);
  stop();
  stop();
  assert.deepEqual(removed, [...targets.keys()]);
});

test('view lifetimes are independent across tabs and windows', () => {
  installZoteroStub();
  const controller = new ToolbarButton();
  const nodes = new Set<any>();
  const view = () => {
    const toolbar = {
      ownerDocument: { createXULElement: () => ({
        style: { setProperty() {} }, setAttribute() {}, addEventListener() {}, removeEventListener() {},
        remove() { nodes.delete(this); },
      }) },
      insertBefore(node: any) { nodes.add(node); },
    };
    return { getElement: (id: string) => id === 'zotero-items-toolbar' ? toolbar : null };
  };
  const first = {} as Window, second = {} as Window;
  const a = view(), b = view(), c = view();
  controller.add(first, a);
  controller.add(first, a);
  controller.add(first, b);
  controller.add(second, c);
  assert.equal(nodes.size, 3);
  controller.remove(a);
  controller.removeWindow(first);
  assert.equal(nodes.size, 1);
  controller.stop();
  assert.equal(nodes.size, 0);
});

test('reader selection controls are scoped to the current event and removed on shutdown', async () => {
  const z = installZoteroStub();
  const hooks = new Map<string, any>();
  z.Reader = {
    registerEventListener(name: string, handler: any) { hooks.set(name, handler); },
    unregisterEventListener(name: string, handler: any) { assert.equal(hooks.get(name), handler); hooks.delete(name); },
  };
  z.HTTP = { request: async () => ({ response: '' }) };
  const controller = new ToolbarButton();
  await controller.startReader();
  const nodes = new Set<unknown>();
  const event = {
    doc: { createElement: () => ({ isConnected: true, addEventListener() {}, remove() { nodes.delete(this); } }) },
    append(node: any) { nodes.add(node); }, params: { annotation: { text: 'a new selection' } },
  };
  hooks.get('renderTextSelectionPopup')(event);
  hooks.get('createViewContextMenu')({ ...event, params: {} });
  assert.equal(nodes.size, 1);
  controller.stop();
  assert.equal(nodes.size, 0);
  assert.equal(hooks.size, 0);
});
