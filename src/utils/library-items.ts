/** Item objects can exist before Zotero has loaded their fields, tags and creators. */
declare const Zotero: any;

const loading = new WeakMap<object, Promise<void>>();

/** Only touch the requested libraries. Coalesce concurrent keyword and semantic
 * reads, and let Zotero determine readiness again after a reload or failure. */
export async function waitForLibraryItems(ids: Iterable<number | null | undefined>): Promise<void> {
  for (const id of new Set(ids)) {
    if (id == null) continue;
    const library = Zotero.Libraries.get?.(id);
    if (!library?.waitForDataLoad || library.getDataLoaded?.('item')) continue;
    let pending = loading.get(library);
    if (!pending) {
      pending = Promise.resolve(library.waitForDataLoad('item')).finally(() => loading.delete(library));
      loading.set(library, pending);
    }
    await pending;
  }
}
