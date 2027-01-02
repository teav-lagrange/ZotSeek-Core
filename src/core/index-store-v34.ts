/** Transactional storage for the v34 pipeline. The active v33 writer switches in #229. */
import { resolveItemAccess } from './item-access';
import { localLibraryIDFromKey, type StableIdentity } from './identity-resolver';
import { openIndexV34, type IndexConnection } from './index-schema-v34';
import { decode, headers, identity, includes, modelKey, passages, validateScope,
  type Attempt, type Passage, type Scope, type Source } from './index-rows-v34';
import { checkCancelled, invalidate, reduce, writeBatch, type Outcome, type Request } from './index-write-v34';

declare const Zotero: any;

export type IndexPass = Readonly<Request & { revision: number }>;
export interface Snapshot extends StableIdentity {
  title: string | null;
  abstract: string | null;
  chunks: readonly (Passage & { chunkIndex: number })[];
  indexedAt: string | null;
  contentHash: string | null;
  wasTruncated: boolean;
  needsUpdate: boolean;
  needsRetry: boolean;
  covered: boolean;
}

// One index path. Serialize access across handles, including opening, recovery,
// VACUUM and shutdown. An opener belongs to its own handle, never to a waiter.
let tail = Promise.resolve();
function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const operation = tail.then(work);
  tail = operation.then(() => {}, () => {});
  return operation;
}

// Remember changes announced while the engine is reading source material.
// SQLite's two pending flags alone cannot distinguish a second notification.
let revision = 0;
let handles = 0;
const changes = new Map<string, Map<Source, number>>();

function scopeKey(scope: Scope) {
  return JSON.stringify([scope.modelId, scope.dimensions, scope.mode, scope.includeChildNotes]);
}

export function counts(rows: readonly Snapshot[]) {
  const searchable = rows.filter(row => row.chunks.length).length;
  return { total: rows.length, searchable, ready: searchable > 0,
    covered: rows.filter(row => row.covered).length, pending: rows.filter(row => row.needsRetry).length };
}

export class IndexStoreV34 {
  private db?: IndexConnection;
  private closing?: Promise<void>;
  private version?: number;
  private cache?: { key: string; rows: readonly Snapshot[] };
  // No durable empty marker in v34. Lose proof on reconnect or an external change.
  private readonly empty = new Set<string>();

  constructor(private readonly open = openIndexV34,
    private readonly accessible: (id: StableIdentity) => boolean = id => resolveItemAccess(id).state === 'ready') {
    handles++;
  }

  begin(request: Request): IndexPass {
    this.running();
    validateScope(request);
    return Object.freeze({ ...request, revision });
  }

  private running() {
    if (this.closing) throw new Error('ZotSeek v34 store has shut down');
  }

  private access<T>(work: (db: IndexConnection) => Promise<T>): Promise<T> {
    return exclusive(async () => {
      this.running();
      const db = this.db ??= await this.open();
      this.running();
      const [row] = await db.execute('PRAGMA data_version');
      const current = Number(row.getResultByIndex(0));
      if (current !== this.version) {
        this.invalidate();
        this.version = current;
      }
      return work(db);
    });
  }

  private invalidate() {
    this.cache = undefined;
    this.empty.clear();
  }

  /** Also invalidate a cached subset when authorization changes outside SQLite. */
  invalidateAccess(): void {
    this.cache = undefined;
  }

  /** The caller supplies resolved parents, including unindexed ones, from the requested scope. */
  read(scope: Scope, selection: readonly StableIdentity[]): Promise<readonly Snapshot[]> {
    const request = { ...scope };
    validateScope(request);
    const unique = new Map(selection.map(id => [identity(id), { libraryKey: id.libraryKey, itemKey: id.itemKey }]));
    return this.access(async db => {
      const ids = [...unique.values()].filter(this.accessible);
      const key = scopeKey(request) + JSON.stringify(ids);
      if (this.cache?.key === key) return this.cache.rows;
      let rows: Snapshot[] = [];
      await db.executeTransaction(async () => {
        const model = await modelKey(db, request, false);
        const info = await headers(db, request, model, ids);
        const keys = [...info.values()].filter(h => h.sources.some(s => includes(request, s))).map(h => h.itemPk);
        const stored = model === null ? undefined : await passages(db, model, keys);
        rows = ids.map(id => {
          const header = info.get(identity(id));
          const source = header ? stored?.get(header.itemPk) ?? [] : [];
          const chunks = source.filter(p => includes(request, p.sourceType)).map(p => {
            const chunk = decode(p, request.dimensions);
            Object.freeze(chunk.embedding);
            return Object.freeze(chunk);
          });
          const verified = chunks.length > 0 || this.empty.has(scopeKey(request) + identity(id));
          return Object.freeze({
            ...id, title: header?.title ?? null, abstract: header?.abstract ?? null, chunks: Object.freeze(chunks),
            indexedAt: header?.indexedAt ?? null, contentHash: header?.contentHash ?? null,
            wasTruncated: !!header?.wasTruncated, needsUpdate: !!header?.needsUpdate, needsRetry: !!header?.needsRetry,
            covered: !!header?.indexedAt && !header.needsUpdate && !header.needsRetry && verified,
          });
        });
      });
      // Membership may change while SQLite is fetching the passages.
      const visible = rows.filter(this.accessible);
      if (visible.length !== rows.length) return Object.freeze(visible);
      this.cache = { key, rows: Object.freeze(rows) };
      return this.cache.rows;
    });
  }

  /** Never expose speculative changes. A failed COMMIT must invalidate cached reads too. */
  private async transaction<T>(db: IndexConnection, work: () => Promise<T>): Promise<T> {
    let result!: T;
    try {
      await db.executeTransaction(async () => {
        result = await work();
        this.running();
      }, db.TRANSACTION_IMMEDIATE);
      return result;
    } catch (error) {
      this.cache = undefined;
      throw error;
    }
  }

  write(pass: IndexPass, input: readonly Attempt[]): Promise<Outcome[]> {
    // Pin identities, links and vectors before queuing behind another operation.
    const attempts = input.map(a => ({
      ...a, chunks: a.chunks.map(p => ({ ...p, embedding: p.embedding.slice() })),
      removedSources: a.removedSources?.map(source => ({ ...source })),
    }));
    return this.access(async db => {
      const ids = new Set<string>();
      checkCancelled(pass);
      for (const attempt of attempts) {
        const key = identity(attempt);
        if (ids.has(key)) throw new Error('Duplicate parent in v34 batch');
        ids.add(key);
        if (!this.accessible(attempt)) throw new Error('Item outside authorized scope');
        if (attempt.success && (!attempt.indexedAt?.trim() || !attempt.contentHash?.trim())) {
          throw new Error('Success requires indexedAt and contentHash');
        }
        if (attempt.success && !attempt.chunks.length && attempt.wasTruncated) {
          throw new Error('Truncation cannot establish a verified empty read');
        }
      }
      if (!attempts.length) return [];
      const updated = (id: StableIdentity) => {
        const events = changes.get(identity(id));
        if (events) for (const [source, at] of events) if (at > pass.revision && includes(pass, source)) return true;
        return false;
      };
      const results = await this.transaction(db, async () => {
        const outcomes: Outcome[] = [];
        for (let i = 0; i < attempts.length; i += 100) {
          outcomes.push(...await writeBatch(db, pass, attempts.slice(i, i + 100), updated));
        }
        checkCancelled(pass);
        if (!attempts.every(this.accessible)) throw new Error('Access lost during write');
        return outcomes;
      });
      results.forEach((result, i) => {
        if (result === 'deferred') return;
        const attempt = attempts[i];
        if (result === 'unchanged' && !pass.confirmReduction) return;
        this.cache = undefined;
        if (result !== 'success') return;
        const key = scopeKey(pass) + identity(attempt);
        if (!attempt.chunks.length) this.empty.add(key);
        else this.empty.delete(key);
      });
      return results;
    });
  }

  reduce(pass: IndexPass, { libraryKey, itemKey }: StableIdentity) {
    const id = { libraryKey, itemKey };
    return this.access(async db => {
      if (!this.accessible(id)) throw new Error('Item outside authorized scope');
      const result = await this.transaction(db, async () => {
        checkCancelled(pass);
        const outcome = await reduce(db, pass, id);
        checkCancelled(pass);
        if (!this.accessible(id)) throw new Error('Access lost during reduction');
        return outcome;
      });
      if (result === 'reduced') this.cache = undefined;
      return result;
    });
  }

  async notify({ libraryKey, itemKey }: StableIdentity, source: Source): Promise<void> {
    this.running();
    const key = identity({ libraryKey, itemKey });
    const events = changes.get(key) ?? new Map<Source, number>();
    events.set(source, ++revision);
    changes.set(key, events);
    return this.access(db => this.transaction(db, async () => {
      const [item] = await db.execute('SELECT item_pk FROM items WHERE library_key=? AND item_key=?',
        [libraryKey, itemKey]);
      if (item) {
        await invalidate(db, Number(item.getResultByIndex(0)), [source]);
        this.cache = undefined;
      }
    }));
  }

  /** Do not enter the store queue while waiting on a host restore. Check persisted
   * state after either outcome, even when the cached Zotero item disagrees. */
  async removeAfter({ libraryKey, itemKey }: StableIdentity, restore: Promise<unknown>) {
    await restore.then(() => {}, () => {});
    return this.remove({ libraryKey, itemKey }, 'if-trashed');
  }

  remove({ libraryKey, itemKey }: StableIdentity, condition: 'confirmed' | 'if-trashed'): Promise<boolean> {
    const params = [libraryKey, itemKey];
    return this.access(async db => {
      if (condition !== 'confirmed' && condition !== 'if-trashed') throw new Error('Unconfirmed deletion');
      const find = async () => (await db.execute(
        'SELECT item_pk FROM items WHERE library_key=? AND item_key=?', params))[0]?.getResultByIndex(0);
      const pk = await find();
      if (pk === undefined) return false;
      const removed = await this.transaction(db, async () => {
        if (await find() !== pk) return false;
        if (condition === 'if-trashed') {
          const libraryID = localLibraryIDFromKey(libraryKey);
          if (libraryID == null) return false;
          const item = new Zotero.Item();
          item.libraryID = libraryID;
          item.key = itemKey;
          await item.loadPrimaryData(true);
          if (!item.id || !item.deleted) return false;
        }
        await db.execute('DELETE FROM items WHERE item_pk=? AND library_key=? AND item_key=?', [Number(pk), ...params]);
        return true;
      });
      if (removed) this.invalidate();
      return removed;
    });
  }

  compact() {
    return this.access(async db => {
      await db.execute('VACUUM');
      this.cache = undefined;
    });
  }

  private async disconnect() {
    const db = this.db;
    this.db = undefined;
    this.version = undefined;
    this.invalidate();
    await db?.close();
  }

  reconnect() {
    return exclusive(async () => {
      this.running();
      await this.disconnect();
      this.running();
      this.db = await this.open();
      this.running();
    });
  }

  close() {
    return this.closing ??= exclusive(async () => {
      if (--handles === 0) changes.clear();
      await this.disconnect();
    });
  }
}
