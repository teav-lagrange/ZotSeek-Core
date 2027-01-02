/** Zotero counts use the requested population, not just the local SQLite index. */
import { prepareSearchLibrary } from '../utils/library-items';
import { ZoteroAPI, type ZoteroItem } from '../utils/zotero-api';
import { identityFromItem, libraryKeyFromLocalID, type StableIdentity } from './identity-resolver';
import { getExcludeTag, hasExcludeTag } from './index-settings';
import { resolveItemAccess } from './item-access';
import type { BulkScope } from './indexing-resume';
import { getScopeV34, getVectorStore, type IVectorStore } from './storage-factory';
import type { Scope } from './index-rows-v34';

declare const Zotero: any;

export interface IndexCounts {
  modelId: string;
  mode: 'abstract' | 'full';
  includeChildNotes: boolean;
  allLibraries: boolean;
  excludeBooks: boolean;
  scopeComplete: boolean;
  total: number;
  searchable: number;
  covered: number;
  pending: number;
  ready: boolean;
  /** Tracked, uncovered parents that can participate in model completion. */
  remaining: number;
}

export function countFilters(scope?: BulkScope) {
  return {
    allLibraries: scope ? scope.type === 'all-libraries' : Zotero.Prefs.get('zotseek.indexScope', true) === 'all',
    excludeBooks: Zotero.Prefs.get('zotseek.excludeBooks', true) !== false,
    excludeTag: getExcludeTag(Zotero),
  };
}

export interface Population {
  ids: StableIdentity[];
  complete: boolean;
  /** Only a whole library read needs to check unmatched keys in the local index. */
  libraries?: Set<string>;
}

export function selectedParents(items: readonly ZoteroItem[]): Population {
  const ids: StableIdentity[] = [];
  let complete = true;
  for (const item of items) {
    if (!item) { complete = false; continue; }
    try {
      if (!item.isRegularItem?.()) continue;
      const id = identityFromItem(item);
      if (id) ids.push(id);
      else complete = false;
    } catch { complete = false; }
  }
  return { ids, complete };
}

/** A resumed library operation keeps its original libraries even if the
 * preferences now describe a different scope. Collections stay selections. */
export function operationParents(items: readonly ZoteroItem[], scope?: BulkScope): Population {
  const population = selectedParents(items);
  if (scope?.type !== 'library' && scope?.type !== 'all-libraries') return population;
  population.libraries = new Set(population.ids.map(id => id.libraryKey));
  try {
    const ids = scope.type === 'library' ? [scope.libraryId]
      : new ZoteroAPI().getAllLibraries().map(lib => lib.libraryID);
    for (const id of ids) {
      const key = libraryKeyFromLocalID(id);
      if (key) population.libraries.add(key);
      else population.complete = false;
    }
  } catch { population.complete = false; }
  return population;
}

/** A temporary lookup failure must never turn a partial result into an empty library. */
export async function libraryParents(filters: ReturnType<typeof countFilters>): Promise<Population> {
  const api = new ZoteroAPI();
  const population = { ids: [] as StableIdentity[], complete: true, libraries: new Set<string>() };
  const ids = new Set<number>([Zotero.Libraries.userLibraryID]);
  if (filters.allLibraries) {
    try {
      for (const lib of api.getAllLibraries()) ids.add(lib.libraryID);
    } catch { population.complete = false; }
  }
  for (const id of ids) {
    const key = libraryKeyFromLocalID(id);
    if (!key || !await prepareSearchLibrary(id)) {
      population.complete = false;
      continue;
    }
    population.libraries.add(key);
    try {
      const library = selectedParents(await api.getLibraryItems(id, filters.excludeBooks));
      for (const parent of library.ids) population.ids.push(parent);
      if (!library.complete) population.complete = false;
    } catch { population.complete = false; }
  }
  return population;
}

/** One read supplies both the displayed counts and the actual completion plan.
 * The store deduplicates by stable identity, including across overlapping selections. */
export async function countRequest(store: Pick<IVectorStore, 'getRequestStatus'>, request: Scope,
  population: Population, filters: ReturnType<typeof countFilters>) {
  if (!store.getRequestStatus || request.mode === 'intermediate') throw new Error('Unsupported request for index counts');
  const { modelId, mode, includeChildNotes } = request;
  const { allLibraries, excludeBooks, excludeTag } = filters;
  const read = { complete: population.complete };
  const rows = await store.getRequestStatus(request, population.ids, read, population.libraries);
  const targets: ZoteroItem[] = [];
  let total = 0, searchable = 0, covered = 0, pending = 0;
  for (const row of rows) {
    const access = resolveItemAccess(row);
    if (access.state === 'wait') read.complete = false;
    if (access.state !== 'ready') continue;
    const item = Zotero.Items.get(access.itemId);
    if (excludeBooks && item.itemType === 'book') continue;
    total++;
    if (row.searchable) searchable++;
    if (row.covered) covered++;
    if (row.needsRetry) pending++;
    // A tag suspends work without hiding the underlying state (T51).
    if (row.tracked && !row.covered && !hasExcludeTag(item, excludeTag)) targets.push(item);
  }
  const counts: IndexCounts = {
    modelId, mode, includeChildNotes, allLibraries, excludeBooks, scopeComplete: read.complete,
    total, searchable, covered, pending, ready: searchable > 0, remaining: targets.length,
  };
  return { counts, targets };
}

export async function libraryCounts(): Promise<IndexCounts> {
  const request = getScopeV34();
  const filters = countFilters();
  return (await countRequest(getVectorStore(), request, await libraryParents(filters), filters)).counts;
}
