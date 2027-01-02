import type { ZoteroStub } from './zotero-stub';

/** Live local IDs by library/key. Group 42 has local library ID 2. */
export function installAccessibleItems(z: ZoteroStub, ids: Map<string, number>) {
  const user = { libraryID: 1, libraryType: 'user' };
  const group = { libraryID: 2, libraryType: 'group', groupID: 42 };
  Object.assign(z.Libraries, {
    userLibraryID: 1,
    get: (id: number) => id === 1 ? user : id === 2 ? group : false,
    getAll: () => [user, group],
  });
  z.Groups = { get: (id: number) => id === 42 ? group : false };
  z.Items.getIDFromLibraryAndKey = (lib: number, key: string) => ids.get(`${lib}/${key}`) ?? false;
  z.Items.get = (id: number) => {
    for (const [identity, current] of ids) {
      if (current !== id) continue;
      const [lib, key] = identity.split('/');
      return { id, libraryID: Number(lib), key, isRegularItem: () => true };
    }
    return false;
  };
}
