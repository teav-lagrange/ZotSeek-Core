/** Item objects can exist before Zotero has loaded their fields, tags and creators. */
declare const Zotero: any;

const loading = new WeakMap<object, Promise<void>>();

/** Start a cold load, or defer a library Zotero is already loading.
 * Share our own pending load between the keyword and semantic branches. */
export async function prepareSearchLibrary(id: number): Promise<boolean> {
  try {
    const lib = Zotero.Libraries.get(id);
    if (!lib) return false;
    if (!lib.getDataLoaded || lib.getDataLoaded('item')) return true;
    if (!loading.has(lib) && lib.getDataLoadedPromise?.('item')) return false;
    await waitForLibraryItems([id]);
    return !!lib.getDataLoaded('item');
  } catch {
    return false;
  }
}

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
