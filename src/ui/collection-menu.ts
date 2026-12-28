/**
 * Visibility rule for the ZotSeek entry in the collection-pane context menu.
 *
 * Zotero builds `zotero-collectionmenu` by walking only its own first N
 * children, so anything a plugin appends stays visible for every row type:
 * libraries, feeds, saved searches, the trash. The collection actions only
 * make sense on collections, so the entry hides itself for everything else
 * (issue #61).
 *
 * Pure logic with an injected pane so it can be unit-tested in Node.
 */

export interface CollectionTreeRowLike {
  isCollection(): boolean;
}

export interface CollectionPaneLike {
  getCollectionTreeRows?: () => CollectionTreeRowLike[] | null | undefined;
}

export function getSelectedCollectionTreeRows(pane: CollectionPaneLike | null | undefined): CollectionTreeRowLike[] {
  return pane?.getCollectionTreeRows?.() ?? [];
}

/**
 * True when the selection is one or more collections and nothing else, which
 * is exactly the set `onIndexCollection()` can act on.
 */
export function shouldShowCollectionMenu(pane: CollectionPaneLike | null | undefined): boolean {
  const rows = getSelectedCollectionTreeRows(pane);
  return rows.length > 0 && rows.every((row) => row.isCollection());
}
