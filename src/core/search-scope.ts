import { resolveItemAccess } from './item-access';
import { IndexChangedError } from './index-revision';
import type { CandidateFilter, SearchEngine } from './search-engine';
import type { HybridSearchOptions } from './hybrid-search';
import { ZoteroAPI } from '../utils/zotero-api';
import { prepareSearchLibrary } from '../utils/library-items';

declare const Zotero: any;
const api = new ZoteroAPI();

/** Membership can change during scoring, a parallel query or a snippet read.
 * Retry the whole request so a stale winner cannot consume a slot. */
export function checkResultAccess(rows: readonly { libraryKey?: string; itemKey: string; itemId?: number }[]) {
  for (const row of rows) {
    const access = resolveItemAccess({ libraryKey: row.libraryKey ?? '', itemKey: row.itemKey });
    if (access.state !== 'ready' || row.itemId !== access.itemId) throw new IndexChangedError();
  }
}

export function excludeBooks(): boolean {
  return Zotero.Prefs.get('zotseek.excludeBooks', true) ?? true;
}

/** Resolve a collection before either branch runs. Never broaden a missing
 * collection or a conflicting pair of filters to the entire library. */
export async function collectionLibrary(collectionId: number, libraryId?: number): Promise<number | null> {
  const collection = await Zotero.Collections.getAsync(collectionId);
  if (!collection || (libraryId !== undefined && collection.libraryID !== libraryId)) return null;
  return collection.libraryID;
}

/** Query live Zotero types without loading the objects for every indexed
 * item. Re-read per request so type changes cannot leave a stale filter. */
export async function excludedItems(libraryId?: number, ids: number[] = []): Promise<Set<number>> {
  const excluded = new Set(ids);
  if (!excludeBooks()) return excluded;
  const search = new Zotero.Search();
  if (libraryId !== undefined) search.libraryID = libraryId;
  search.addCondition('itemType', 'is', 'book');
  // Keep the exclusion set complete even while trash cleanup is queued.
  search.addCondition('includeDeleted', 'true');
  for (const id of await search.search()) excluded.add(id);
  return excluded;
}

/** The dialog and HTTP adapters need a local item for navigation. */
export async function eligibleCandidates(opts: HybridSearchOptions): Promise<CandidateFilter> {
  let members: Set<number> | undefined;
  if (opts.collectionId !== undefined) {
    const items = await api.getCollectionItems(opts.collectionId, opts.libraryId);
    members = new Set(items.map(item => item.id));
  }
  return ({ itemId }) => itemId !== undefined && itemId > 0 && itemId !== opts.excludeItemId
    && (!members || members.has(itemId));
}

/** Preserve personal keyword search on an empty index. Only include groups
 * present both in Zotero and in the index, unless explicitly requested. */
async function keywordLibraries(engine: SearchEngine, libraryId?: number): Promise<number[]> {
  if (libraryId !== undefined) return [libraryId];
  const libraries = api.getAllLibraries();
  const keys = libraries.filter(lib => lib.libraryType === 'group' && lib.groupID)
    .map(lib => 'group:' + lib.groupID);
  const covered = keys.length ? await engine.getIndexedLibraryKeys(keys) : new Set<string>();
  return libraries.filter(lib => lib.libraryType === 'user' || covered.has('group:' + lib.groupID))
    .map(lib => lib.libraryID);
}

/** Native quick search runs in one library at a time. Return child matches
 * too, so notes, annotations and PDF text can be credited to their owner. */
export async function* keywordMatches(
  engine: SearchEngine, query: string, opts: HybridSearchOptions
): AsyncGenerator<{ libraryId: number; ids: number[] }> {
  const ids = await keywordLibraries(engine, opts.libraryId);
  for (const id of ids) {
    if (!await prepareSearchLibrary(id)) continue;
    const search = new Zotero.Search();
    search.libraryID = id;
    if (opts.collectionId !== undefined) {
      search.addCondition('collectionID', 'is', String(opts.collectionId));
      search.addCondition('includeParentsAndChildren', 'true');
      search.addCondition('recursive', 'true');
    }
    search.addCondition('quicksearch-everything', 'contains', query);
    yield { libraryId: id, ids: await search.search() };
  }
}
