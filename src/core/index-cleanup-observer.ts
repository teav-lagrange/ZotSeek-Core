import type { IVectorStore } from './storage-factory';
import type { IndexingEngine } from './indexing-engine';
import { identityFromItem, libraryKeyFromLocalID } from './identity-resolver';
import { identityFromNotifierData } from './notifier-identity';

declare const Zotero: any;

interface CleanupContext {
  engine: Pick<IndexingEngine, 'cleanup'>;
  ready(): Promise<IVectorStore | null>;
  invalidateCache(): void;
  invalidateItems(ids: number[]): void;
  logger: { info(message: string): void; error(message: string): void };
}

/** Resolve identities at notification time, before an active writer finishes. */
function deletion(id: number, extra: any) {
  const item = Zotero.Items.get(id);
  const identity = item
    ? identityFromItem(item)
    : identityFromNotifierData(extra, libraryKeyFromLocalID);
  return { id, identity };
}

export function cleanupObserver(ctx: CleanupContext) {
  return {
    async notify(event: string, type: string, ids: Array<string | number>, extraData: any) {
      // A group can be rejoined. Keep its embeddings and discard stale local IDs.
      if (type === 'group') {
        if (event === 'delete') ctx.invalidateCache();
        return;
      }
      if (type !== 'item' || (event !== 'trash' && event !== 'delete')) return;
      try {
        const targets = ids.map(Number).filter(Number.isSafeInteger)
          .map(id => deletion(id, extraData?.[id]));
        if (!targets.length) return;
        await ctx.engine.cleanup(async () => {
          const store = await ctx.ready();
          if (!store) return;
          const cleaned: number[] = [];
          try {
            for (const { id, identity } of targets) {
              const target = identity ?? identityFromItem(Zotero.Items.get(id));
              if (!target) continue;
              // A restore may commit while the delete waits for its transaction.
              const removed = await store.deleteItem(target.libraryKey, target.itemKey,
                event === 'trash' ? 'if-trashed' : undefined);
              if (removed) cleaned.push(id);
            }
          } finally {
            if (cleaned.length) ctx.invalidateItems(cleaned);
          }
          ctx.logger.info(`Cleaned up embeddings for ${cleaned.length} items after ${event}`);
        });
      } catch (error) {
        ctx.logger.error(`Failed to clean up embeddings on ${event}: ${error}`);
      }
    },
  };
}
