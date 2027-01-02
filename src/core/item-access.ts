import type { StableIdentity } from './identity-resolver';

declare const Zotero: any;

export type ItemAccess =
  | { state: 'ready'; libraryId: number; itemId: number }
  | { state: 'wait' | 'out' };

/**
 * Check the live Zotero registry in both directions. Local IDs in an embedding
 * cache can outlive a group or change after a library is reloaded. Neither a
 * missing key nor a failed lookup proves deletion. This read never purges data.
 */
export function resolveItemAccess({ libraryKey, itemKey }: StableIdentity, z = Zotero): ItemAccess {
  try {
    let libraryId: number;
    let groupId: number | undefined;
    if (libraryKey === 'user') {
      libraryId = z.Libraries.userLibraryID;
    } else {
      const match = /^group:([1-9]\d*)$/.exec(libraryKey);
      if (!match || !Number.isSafeInteger(Number(match[1]))) return { state: 'wait' };
      groupId = Number(match[1]);
      const group = z.Groups.get(groupId);
      if (!group) {
        // A registered group can still be loading. Only an absent group is out.
        const libraries = z.Libraries.getAll();
        return Array.isArray(libraries) && !libraries.some(lib => lib.groupID === groupId)
          ? { state: 'out' } : { state: 'wait' };
      }
      libraryId = group.libraryID;
    }
    if (!Number.isSafeInteger(libraryId) || libraryId <= 0 || !itemKey) return { state: 'wait' };
    const lib = z.Libraries.get(libraryId);
    if (!lib || (groupId === undefined
      ? lib.libraryType !== 'user'
      : lib.libraryType !== 'group' || lib.groupID !== groupId)) return { state: 'wait' };
    if (lib.getDataLoaded && !lib.getDataLoaded('item')) return { state: 'wait' };

    const itemId = z.Items.getIDFromLibraryAndKey(libraryId, itemKey);
    if (!Number.isSafeInteger(itemId) || itemId <= 0) return { state: 'wait' };
    const item = z.Items.get(itemId);
    if (!item || item.id !== itemId || item.libraryID !== libraryId || item.key !== itemKey) {
      return { state: 'wait' };
    }
    if (item.deleted || (item.isRegularItem && !item.isRegularItem())) return { state: 'out' };
    return { state: 'ready', libraryId, itemId };
  } catch {
    return { state: 'wait' };
  }
}
