/** Only actual collections support collection indexing. */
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
