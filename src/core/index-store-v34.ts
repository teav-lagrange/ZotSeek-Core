/** Transactional storage for the v34 pipeline. */
import { resolveItemAccess } from './item-access';
import { localLibraryIDFromKey, type StableIdentity } from './identity-resolver';
import { openIndexV34, type IndexConnection } from './index-schema-v34';
import { decode, headers, identity, includes, modelKey, passages, validateScope,
  type Attempt, type IndexProblem, type Passage, type Scope, type Source } from './index-rows-v34';
import { checkCancelled, invalidate, reduce, writeBatch, type Outcome, type Request, type WriteResult } from './index-write-v34';

declare const Zotero: any;

export type IndexPass = Readonly<Request & { revision: number }>;
type InvalidVector = Pick<Passage, 'sourceType' | 'attachmentKey' | 'noteKey' | 'pageNumber' | 'chunkText'>;

export interface Snapshot extends StableIdentity {
  /** An unsuccessful first attempt also has an exact configuration row. */
  hasHistory?: boolean;
  /** Transient repair evidence. Never reuse these passages for embedding. */
  invalidVectors?: readonly InvalidVector[];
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
  // Session evidence keys start with the model and end with the stable identity.
  return JSON.stringify(scope.modelId) + JSON.stringify([scope.dimensions, scope.mode, scope.includeChildNotes]);
}

function passageKey(scope: Scope, id: StableIdentity) {
  return JSON.stringify(scope.modelId) + identity(id);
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
  private readonly problems = new Map<string, IndexProblem>();
  // Only bad vectors already encountered by search or a targeted read. A
  // physical passage is shared by all requests that include its source.
  private readonly invalid = new Map<string, Map<number, { sourceType: Source; key?: string }>>();
  private readonly evidenceListeners = new Set<() => void>();

  constructor(private readonly open = openIndexV34,
    private readonly accessible: (id: StableIdentity) => boolean = id => resolveItemAccess(id).state === 'ready') {
    handles++;
  }

  init(): Promise<void> {
    return this.access(async () => {});
  }

  isReady(): boolean {
    return !!this.db && !this.closing;
  }

  protected verifiedEmpty(scope: Scope, id: StableIdentity): boolean {
    return this.empty.has(scopeKey(scope) + identity(id));
  }

  protected lastProblem(scope: Scope, id: StableIdentity) {
    return this.problems.get(scopeKey(scope) + identity(id));
  }

  /** Search can discover damage without an indexing write or Zotero edit. */
  watchStatusEvidence(listener: () => void) {
    this.evidenceListeners.add(listener);
    return () => this.evidenceListeners.delete(listener);
  }

  protected rememberInvalid(scope: Scope, id: StableIdentity, index: number, sourceType: Source, key?: string) {
    const parent = passageKey(scope, id);
    let chunks = this.invalid.get(parent);
    if (!chunks) this.invalid.set(parent, chunks = new Map());
    const known = chunks.has(index);
    chunks.set(index, { sourceType, key });
    if (!known) for (const listener of this.evidenceListeners) listener();
  }

  protected invalidCount(scope: Scope, id: StableIdentity): number {
    if (!this.invalid.size) return 0;
    const chunks = this.invalid.get(passageKey(scope, id));
    let count = 0;
    for (const chunk of chunks?.values() ?? []) if (includes(scope, chunk.sourceType)) count++;
    return count;
  }

  /** After commit, keep evidence for retained passages even on a failed repair. */
  private forgetRemoved(scope: Scope, id: StableIdentity, removed?: Attempt['removedSources']) {
    if (!this.invalid.size) return;
    const parent = passageKey(scope, id);
    const chunks = this.invalid.get(parent);
    if (!chunks) return;
    for (const [index, chunk] of chunks) {
      if (!includes(scope, chunk.sourceType) ||
          removed?.some(s => s.sourceType === chunk.sourceType && s.key === chunk.key)) chunks.delete(index);
    }
    if (!chunks.size) this.invalid.delete(parent);
  }

  /** Zotero also emits a fieldless parent modify for some child changes. */
  summaryMatches(id: StableIdentity, title: string, abstract: string | null) {
    return this.access(async db => {
      if (!this.accessible(id)) return false;
      const [row] = await db.execute(
        'SELECT 1 FROM items WHERE library_key=? AND item_key=? AND title=? AND abstract IS ?',
        [id.libraryKey, id.itemKey, title, abstract]);
      return !!row;
    });
  }

  /** Inspect origins before a manual reduction. Do not fetch any embeddings. */
  excludedSources(scope: Scope, selection: readonly StableIdentity[]): Promise<Set<Source>> {
    const request = { ...scope };
    validateScope(request);
    const ids = selection.map(({ libraryKey, itemKey }) => ({ libraryKey, itemKey }));
    return this.access(async db => {
      const model = await modelKey(db, request, false);
      const excluded = new Set<Source>();
      if (model === null) return excluded;
      const info = await headers(db, request, model, ids.filter(this.accessible));
      for (const row of info.values()) {
        if (!this.accessible(row)) continue;
        for (const source of row.sources) if (!includes(request, source)) excluded.add(source);
      }
      return excluded;
    });
  }

  async needsReduction(scope: Scope, selection: readonly StableIdentity[]): Promise<boolean> {
    return (await this.excludedSources(scope, selection)).size > 0;
  }

  begin(request: Request): IndexPass {
    this.running();
    validateScope(request);
    return Object.freeze({ ...request, revision });
  }

  private running() {
    if (this.closing) throw new Error('ZotSeek v34 store has shut down');
  }

  protected access<T>(work: (db: IndexConnection) => Promise<T>): Promise<T> {
    return exclusive(async () => {
      this.running();
      const db = this.db ??= await this.open();
      this.running();
      const [row] = await db.execute('PRAGMA data_version');
      const current = Number(row.getResultByIndex(0));
      if (current !== this.version) {
        if (this.version !== undefined) this.invalidate();
        this.version = current;
      }
      return work(db);
    });
  }

  /** The live search adapter announces writes before entering the exclusive queue. */
  protected mutate<T>(work: (db: IndexConnection) => Promise<T>): Promise<T> {
    return this.access(work);
  }

  protected invalidate(target?: StableIdentity | string) {
    this.invalidateAccess();
    for (const listener of this.evidenceListeners) listener();
    if (target === undefined) {
      this.empty.clear();
      this.problems.clear();
      this.invalid.clear();
      return;
    }
    const model = typeof target === 'string';
    const part = model ? JSON.stringify(target) : identity(target);
    const matches = (key: string) => model ? key.startsWith(part) : key.endsWith(part);
    for (const key of this.empty) if (matches(key)) this.empty.delete(key);
    for (const key of this.problems.keys()) if (matches(key)) this.problems.delete(key);
    for (const key of this.invalid.keys()) if (matches(key)) this.invalid.delete(key);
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
          const chunks = [];
          const invalidVectors: InvalidVector[] = [];
          for (const p of source) {
            if (!includes(request, p.sourceType)) continue;
            const chunk = decode(p, request.dimensions);
            if (!chunk) {
              const { sourceType, attachmentKey, noteKey, pageNumber, chunkText } = p;
              this.rememberInvalid(request, id, p.chunkIndex, sourceType, attachmentKey ?? noteKey);
              invalidVectors.push(Object.freeze({ sourceType, attachmentKey, noteKey, pageNumber, chunkText }));
              continue;
            }
            Object.freeze(chunk.embedding);
            chunks.push(Object.freeze(chunk));
          }
          const verified = !invalidVectors.length && (chunks.length > 0 || this.verifiedEmpty(request, id));
          return Object.freeze({
            hasHistory: !!header?.hasHistory, invalidVectors: Object.freeze(invalidVectors),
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
  protected async transaction<T>(db: IndexConnection, work: () => Promise<T>): Promise<T> {
    let result!: T;
    try {
      await db.executeTransaction(async () => {
        result = await work();
        this.running();
      }, db.TRANSACTION_IMMEDIATE);
      return result;
    } catch (error) {
      this.invalidateAccess();
      throw error;
    }
  }

  async write(pass: IndexPass, input: readonly Attempt[]): Promise<Outcome[]> {
    return (await this.commit(pass, input)).map(result => result.outcome);
  }

  /** Count inserted passages only after COMMIT. Retained passages are not new work. */
  commit(pass: IndexPass, input: readonly Attempt[]): Promise<WriteResult[]> {
    // Pin identities, links and vectors before queuing behind another operation.
    const attempts = input.map(a => ({
      ...a, chunks: a.chunks.map(p => ({ ...p, embedding: p.embedding.slice() })),
      removedSources: a.removedSources?.map(source => ({ ...source })),
    }));
    return this.mutate(async db => {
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
        const outcomes: WriteResult[] = [];
        for (let i = 0; i < attempts.length; i += 100) {
          outcomes.push(...await writeBatch(db, pass, attempts.slice(i, i + 100), updated,
            id => this.verifiedEmpty(pass, id)));
        }
        checkCancelled(pass);
        if (!attempts.every(this.accessible)) throw new Error('Access lost during write');
        return outcomes;
      });
      // A notification can also arrive during the last statement or COMMIT.
      if (pass.kind === 'repair') {
        results.forEach((result, i) => { if (updated(attempts[i])) result.pending = true; });
      }
      if (results.some(({ outcome: r }) => r !== 'deferred' && (r !== 'unchanged' || pass.confirmReduction))) this.invalidateAccess();
      results.forEach(({ outcome: result }, i) => {
        if (result === 'deferred') return;
        const attempt = attempts[i];
        const key = scopeKey(pass) + identity(attempt);
        // Record only a committed diagnosis. No child identifiers, text, or history.
        if (result === 'retry' && attempt.problem) this.problems.set(key, attempt.problem);
        else this.problems.delete(key);
        if (result !== 'success') {
          this.forgetRemoved(pass, attempt, attempt.removedSources);
          return;
        }
        if (this.invalid.size) this.invalid.delete(passageKey(pass, attempt));
        if (!attempt.chunks.length) this.empty.add(key);
        else this.empty.delete(key);
      });
      return results;
    });
  }

  reduce(pass: IndexPass, { libraryKey, itemKey }: StableIdentity) {
    const id = { libraryKey, itemKey };
    return this.mutate(async db => {
      if (!this.accessible(id)) throw new Error('Item outside authorized scope');
      const result = await this.transaction(db, async () => {
        checkCancelled(pass);
        const outcome = await reduce(db, pass, id);
        checkCancelled(pass);
        if (!this.accessible(id)) throw new Error('Access lost during reduction');
        return outcome;
      });
      if (result === 'reduced') {
        this.forgetRemoved(pass, id);
        this.invalidateAccess();
      }
      return result;
    });
  }

  async notify({ libraryKey, itemKey }: StableIdentity, source: Source): Promise<void> {
    this.running();
    const key = identity({ libraryKey, itemKey });
    const events = changes.get(key) ?? new Map<Source, number>();
    events.set(source, ++revision);
    changes.set(key, events);
    return this.mutate(db => this.transaction(db, async () => {
      const [item] = await db.execute('SELECT item_pk FROM items WHERE library_key=? AND item_key=?',
        [libraryKey, itemKey]);
      if (item) {
        await invalidate(db, Number(item.getResultByIndex(0)), [source]);
        this.invalidateAccess();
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
    return this.mutate(async db => {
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
      if (removed) this.invalidate({ libraryKey, itemKey });
      return removed;
    });
  }

  compact() {
    return this.mutate(async db => {
      await db.execute('VACUUM');
      this.invalidateAccess();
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
