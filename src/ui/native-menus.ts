import { nativeLog } from '../utils/logger';
import { type CollectionTreeRowLike, shouldShowCollectionMenu } from './collection-menu';

interface Context {
  menuElem: Element;
  items?: any[];
  collectionTreeRows?: (CollectionTreeRowLike & { ref: any })[];
  setVisible(visible: boolean): void;
  setEnabled(enabled: boolean): void;
}
interface Actions {
  search(win: Window | null): void;
  similar(items: any[], win: Window | null): Promise<void>;
  indexSelected(items: any[]): Promise<void>;
  indexCollection(collections: any[]): Promise<void>;
  updateLibrary(): Promise<void>;
  backfillNotes(): Promise<void>;
  repairIndex(items?: any[]): Promise<void>;
  remove(items: any[]): Promise<void>;
}
type MenuAPI = {
  registerMenu(options: object): string | false;
  unregisterMenu(id: string): void;
};

const icon = 'chrome://zotseek/content/icons/icon-toolbar.svg';
const selected = (ctx: Context) => [...(ctx.items ?? [])];
const collectionsOnly = (ctx: Context) =>
  shouldShowCollectionMenu({ getCollectionTreeRows: () => ctx.collectionTreeRows });
const owner = (ctx: Context) => ctx.menuElem.ownerDocument.defaultView;

/** Register once per plugin. Use the context of the command, even when focus moves. */
export function registerMenus(manager: MenuAPI, actions: Actions): () => void {
  const ids = new Set<string>();
  const command = (key: string, run: (context: Context) => void | Promise<void>) => ({
    menuType: 'menuitem', l10nID: 'zotseek-menu-' + key,
    async onCommand(_event: Event, ctx: Context) {
      try { await run(ctx); }
      catch (error) { nativeLog.error('Menu command failed', key, error); }
    },
  });
  const register = (target: string, menus: object[]) => {
    const id = manager.registerMenu({
      menuID: 'zotseek-' + target.split('/').pop(), pluginID: 'zotseek@zotero.org', target, menus,
    });
    if (id) ids.add(id);
    else nativeLog.error('Could not register menu', target);
  };
  const common = () => [
    {
      ...command('indexCollection', ctx => actions.indexCollection(
        (ctx.collectionTreeRows ?? []).filter(row => row.isCollection()).map(row => row.ref)
      )),
      onShowing: (_: Event, ctx: Context) => ctx.setEnabled(collectionsOnly(ctx)),
    },
    command('updateLibrary', actions.updateLibrary),
  ];
  const search = () => command('openZotSeek', ctx => actions.search(owner(ctx)));
  const submenu = () => ({ menuType: 'submenu', l10nID: 'zotseek-menu-submenu', icon });
  const stop = () => {
    for (const id of ids) {
      try { manager.unregisterMenu(id); }
      catch (error) { nativeLog.warn('Could not remove menu', id, error); }
    }
    ids.clear();
  };
  try {
    register('main/menubar/tools', [{ ...search(), l10nID: 'zotseek-menuTools-search', icon }]);
    register('main/library/item', [
      { ...command('findSimilar', ctx => actions.similar(selected(ctx), owner(ctx))), icon },
      { ...submenu(), menus: [
        search(),
        command('indexSelected', ctx => actions.indexSelected(selected(ctx))),
        ...common(),
        command('backfillNotes', actions.backfillNotes),
        command('repairSelected', ctx => actions.repairIndex(selected(ctx))),
        command('repairIndex', () => actions.repairIndex()),
        { menuType: 'separator' },
        command('removeFromIndex', ctx => actions.remove(selected(ctx))),
      ] },
    ]);
    register('main/library/collection', [{
      ...submenu(), menus: [search(), ...common()],
      onShowing: (_: Event, ctx: Context) => ctx.setVisible(collectionsOnly(ctx)),
    }]);
  } catch (error) {
    stop();
    nativeLog.error('Native menu registration failed', error);
  }
  return stop;
}
