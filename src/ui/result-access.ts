import { identityFromItem, type StableIdentity } from '../core/identity-resolver';
import { resolveItemAccess } from '../core/item-access';
import { getZotero } from '../utils/zotero-helper';

/** A loaded dialog still holds the old local IDs after a group is rejoined. */
export function canReuseItem(row: StableIdentity & { itemId?: number }): boolean {
  const access = resolveItemAccess(row);
  return access.state === 'ready' && access.itemId === row.itemId;
}

/** Hybrid hits carry no library key. Capture it once while their metadata
 * is loaded, so a later lookup cannot silently bind a row to a new library. */
export function captureResultAccess(rows: readonly { itemId: number; itemKey: string }[]): () => boolean {
  const items = new Map<number, StableIdentity & { itemId: number }>();
  const Z = getZotero();
  for (const { itemId, itemKey } of rows) {
    let identity = items.get(itemId);
    if (!identity) {
      try {
        const keys = identityFromItem(Z.Items.get(itemId));
        if (!keys) return () => false;
        identity = { ...keys, itemId };
        items.set(itemId, identity);
      } catch {
        return () => false;
      }
    }
    if (identity.itemKey !== itemKey) return () => false;
  }
  const snapshot = [...items.values()];
  return () => snapshot.every(canReuseItem);
}

/** An open results window can outlive a group membership or a local item. */
export function watchResultAccess(win: Window, check: () => void): () => void {
  win.addEventListener('activate', check);
  const notifier = getZotero()?.Notifier;
  const id = notifier?.registerObserver({
    notify(event: string, type: string) {
      if (type === 'group' || event === 'trash' || event === 'delete') check();
    },
  }, ['group', 'item'], 'zotseek-results');
  return () => {
    win.removeEventListener('activate', check);
    if (id != null) notifier.unregisterObserver(id);
  };
}
