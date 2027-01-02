/** Adapter between the live search and maintenance services and the v34 writer. */
import { prepareSearchLibrary } from '../utils/library-items';
import { EmbeddingCache, type CachedEmbedding } from './embedding-cache';
import { identityFromItem, libraryKeyFromLocalID, localLibraryIDFromKey, type StableIdentity } from './identity-resolver';
import { candidates, countDocumentParents, modelStats, repairCandidates, snippets, summaries, visible } from './index-reader-v34';
import { checkGeneration, indexGeneration, withIndexWrite } from './index-revision';
import { identity as identityKey, validateScope, type Scope } from './index-rows-v34';
import { getIndexPathV34, type IndexConnection } from './index-schema-v34';
import { getIndexingMode } from './index-settings';
import { IndexStoreV34 } from './index-store-v34';
import { resolveItemAccess } from './item-access';
import { getActiveModelId, getModel } from './model-registry';
import type { DeletedChildParent, ItemIndexStatus, PaperEmbedding, ReadScope, RequestRead, RequestStatus, VectorStoreStats } from './storage-types';

declare const Zotero: any;

export function getScopeV34(modelId = getActiveModelId(), dimensions = getModel(modelId)?.dimensions): Scope {
  if (!dimensions) throw new Error(`Unknown embedding model: ${modelId}`);
  const scope = { modelId, dimensions, mode: getIndexingMode(Zotero),
    includeChildNotes: Zotero.Prefs.get('zotseek.indexNotes', true) === true };
  validateScope(scope);
  return scope;
}

function identity({ libraryKey, itemKey }: StableIdentity): StableIdentity {
  return { libraryKey, itemKey };
}

async function bytes(db: IndexConnection, pages: 'page_count' | 'freelist_count') {
  const [size] = await db.execute('PRAGMA page_size');
  const [count] = await db.execute(`PRAGMA ${pages}`);
  return Number(size.getResultByIndex(0)) * Number(count.getResultByIndex(0));
}

export class VectorStoreV34 extends IndexStoreV34 {
  private vectors?: { key: string; cache: EmbeddingCache };

  get v34() { return this; }
  getDatabasePath() { return getIndexPathV34(); }
  shutdown() { return this.close(); }

  protected override async mutate<T>(work: (db: IndexConnection) => Promise<T>): Promise<T> {
    let result!: T;
    await withIndexWrite(indexGeneration(), async () => { result = await this.access(work); });
    return result;
  }

  override invalidateAccess(): void {
    super.invalidateAccess();
    indexGeneration().value++;
    this.vectors = undefined;
  }

  invalidateCache(): void { this.invalidateAccess(); }

  async getAllCached(libraryId?: number, modelId?: string, generation?: number): Promise<CachedEmbedding[]> {
    const libraryKey = libraryId === undefined ? undefined : libraryKeyFromLocalID(libraryId);
    if (libraryKey === null) return [];
    const scope = getScopeV34(modelId);
    const key = JSON.stringify(scope);
    const { rows, revision } = await this.access(async db => {
      if (this.vectors?.key !== key) {
        this.vectors = { key, cache: new EmbeddingCache(
          want => candidates(db, scope, want.libraryKey, (...args) => this.rememberInvalid(scope, ...args)),
          () => {}, // The live check below also re-resolves previously valid IDs.
          indexGeneration(),
        ) };
      }
      const revision = generation ?? indexGeneration().value;
      const rows = await this.vectors.cache.get({ libraryKey, modelId: scope.modelId }, revision);
      return { rows, revision };
    });

    // Never hold the SQL queue while waiting on Zotero. A warm cache must not
    // grant continued access to a group that was left or is still loading.
    await Promise.all([...new Set(rows.map(r => r.libraryKey))].map(key => {
      const library = localLibraryIDFromKey(key);
      return library === null ? false : prepareSearchLibrary(library);
    }));
    checkGeneration(indexGeneration(), revision);
    const result: CachedEmbedding[] = [];
    let itemPk: number | undefined, itemId: number | undefined;
    for (const row of rows) {
      if (itemPk !== row.itemPk) {
        itemPk = row.itemPk;
        const access = resolveItemAccess(row);
        itemId = access.state === 'ready' && (libraryId === undefined || access.libraryId === libraryId)
          ? access.itemId : undefined;
      }
      if (itemId === undefined) continue;
      // Do not change the local ID held by an in-flight search after a reload.
      row.itemId ??= itemId;
      result.push(row.itemId === itemId ? row : { ...row, itemId });
    }
    return result;
  }

  async getItemChunksByIdentity(libraryKey: string, itemKey: string): Promise<PaperEmbedding[]> {
    const scope = getScopeV34();
    const [item] = await this.read(scope, [{ libraryKey, itemKey }]);
    if (!item) return [];
    const access = resolveItemAccess(item);
    if (access.state !== 'ready') return [];
    return item.chunks.map(chunk => ({
      ...chunk, libraryKey, itemKey, itemId: access.itemId, libraryId: access.libraryId, modelId: scope.modelId,
      title: item.title ?? '', abstract: item.abstract ?? undefined, chunkText: chunk.chunkText ?? undefined,
      embedding: [...chunk.embedding], indexedAt: item.indexedAt ?? '', contentHash: item.contentHash ?? '',
      wasTruncated: item.wasTruncated,
    }));
  }

  getChunkTexts(pairs: { itemPk: number; chunkIndex: number }[], modelId?: string) {
    const scope = getScopeV34(modelId);
    return this.access(db => snippets(db, scope, { pairs }));
  }

  getChunkTextsContaining(itemPks: number[], terms: string[], modelId?: string) {
    const scope = getScopeV34(modelId);
    return this.access(db => snippets(db, scope, { itemPks, terms }));
  }

  /** Keyword scope is independent of the embedding model. Do not mask a cold group. */
  getIndexedLibraryKeys(keys: string[]) {
    return this.access(async db => {
      const found = new Set<string>();
      for (let i = 0; i < keys.length; i += 400) {
        const batch = keys.slice(i, i + 400);
        const rows = await db.execute(`SELECT DISTINCT i.library_key FROM items i
          WHERE i.library_key IN (${batch.map(() => '?').join(',')})
            AND EXISTS (SELECT 1 FROM chunks c WHERE c.item_pk=i.item_pk)`, batch);
        for (const row of rows) found.add(String(row.getResultByIndex(0)));
      }
      return new Set([...found].filter(k => localLibraryIDFromKey(k) !== null));
    });
  }

  private status(scope: Scope, read?: ReadScope, ids?: StableIdentity[], allModels = false) {
    return this.access(async db => {
      const rows = await summaries(db, scope, ids, allModels ? 'storage' : 'request');
      return rows.filter(r => visible(r, read)).map(r => ({
        ...r, covered: !!r.indexedAt && !r.needsUpdate && !r.needsRetry && (r.chunks > 0 || this.verifiedEmpty(scope, r)),
      }));
    });
  }

  /** Zotero supplies the population, including parents absent from the index.
   * Never decode a library of embeddings just to refresh a count or column. */
  async getRequestStatus(scope: Scope, selection: readonly StableIdentity[], read?: RequestRead,
    libraries?: ReadonlySet<string>): Promise<RequestStatus[]> {
    const request = { ...scope };
    validateScope(request);
    const keys = libraries && new Set(libraries);
    const selected = new Map<string, StableIdentity>();
    for (const id of selection) {
      if (!keys || keys.has(id.libraryKey)) selected.set(identityKey(id), identity(id));
    }
    if (!selected.size && !keys?.size) return [];
    return this.access(async db => {
      const rows = await summaries(db, request, keys ? undefined : [...selected.values()],
        read?.forColumn ? 'column' : 'request');
      const stored = new Map<string, typeof rows[number]>();
      for (const row of rows) {
        if (keys && !keys.has(row.libraryKey)) continue;
        const key = identityKey(row);
        if (selected.has(key)) stored.set(key, row);
        // A whole library can have a temporarily unresolved index key that
        // Zotero could not enumerate. Signal WAIT without expanding the scope.
        else if (keys && read?.complete) visible(row, read);
      }
      const result: RequestStatus[] = [];
      for (const [key, id] of selected) {
        if (!visible(id, read)) continue;
        const row = stored.get(key);
        const invalid = this.invalidCount(request, id);
        const searchable = (row?.chunks ?? 0) > invalid;
        const prior = row?.column?.previous;
        if (prior?.current) {
          prior.current = !invalid && (searchable || this.verifiedEmpty({ ...request, ...prior }, id));
        }
        result.push({
          ...id, tracked: !!row, searchable, indexedAt: row?.indexedAt ?? null,
          ...(row?.column && { column: {
            ...row.column, problem: row.needsRetry ? this.lastProblem(request, id) : undefined,
          } }),
          needsRetry: !!row?.needsRetry, needsUpdate: !!row?.needsUpdate, wasTruncated: !!row?.wasTruncated,
          covered: !!row?.indexedAt && !row.needsRetry && !row.needsUpdate && !invalid &&
            (searchable || this.verifiedEmpty(request, id)),
        });
      }
      return result;
    });
  }

  async getIndexStatusByIdentity(ids: StableIdentity[]) {
    const result = new Map<string, ItemIndexStatus>();
    for (const row of await this.status(getScopeV34(), undefined, ids)) {
      if (!row.covered || !row.indexedAt || !row.chunks) continue;
      result.set(`${row.libraryKey}|${row.itemKey}`, {
        ...identity(row), indexedAt: row.indexedAt, wasTruncated: row.wasTruncated,
        chunkCount: row.chunks, pagesIndexed: 0, pagesTotal: 0,
      });
    }
    return result;
  }

  async isIndexedByIdentity(libraryKey: string, itemKey: string) {
    // A single-item action requires a usable vector. Keep bulk statistics
    // independent of decoding every embedding in the library.
    const [row] = await this.read(getScopeV34(), [{ libraryKey, itemKey }]);
    return !!row?.chunks.length;
  }

  async isIndexed(itemId: number) {
    const id = identityFromItem(Zotero.Items.get(itemId));
    return !!id && this.isIndexedByIdentity(id.libraryKey, id.itemKey);
  }

  async listIndexedIdentities(modelId: string, includePartial = false, read?: ReadScope,
    selection?: readonly StableIdentity[]) {
    if (selection?.length === 0) return [];
    const scope = getScopeV34(modelId);
    const ids = selection && [...new Map(selection.map(id => [identityKey(id), identity(id)])).values()];
    if (includePartial) return this.access(db => repairCandidates(db, scope, read, ids));
    const rows = await this.status(scope, read, ids);
    return rows.filter(r => r.covered).map(identity);
  }

  async countIndexedItems(modelId: string, includePartial = false, read?: ReadScope) {
    return (await this.listIndexedIdentities(modelId, includePartial, read)).length;
  }

  async countIndexedItemsWithDocumentText(modelId: string) {
    const scope = getScopeV34(modelId);
    return this.access(db => countDocumentParents(db, scope));
  }

  async getItemsMissingModel(modelId: string, read?: ReadScope) {
    return (await this.status(getScopeV34(modelId), read)).filter(r => !r.covered).map(identity);
  }

  async getCoverage(modelId: string) {
    const rows = await this.status(getScopeV34(modelId));
    return { covered: rows.filter(r => r.covered).length, total: rows.length };
  }

  getPerModelStats() {
    const scope = getScopeV34();
    return this.access(db => modelStats(db, scope));
  }

  async getStats(read?: ReadScope): Promise<VectorStoreStats> {
    const scope = getScopeV34();
    const storageUsedBytes = await this.access(db => bytes(db, 'page_count'));
    const rows = await this.status(scope, read, undefined, true);
    let totalChunks = 0, indexedPapers = 0, chunksWithLocation = 0, covered = 0, latest = '';
    for (const r of rows) {
      if (r.covered) covered++;
      if (r.indexedAt && r.indexedAt > latest) latest = r.indexedAt;
      if (r.allChunks) indexedPapers++;
      totalChunks += r.allChunks;
      chunksWithLocation += r.withLocation;
    }
    return {
      totalPapers: rows.length, indexedPapers, totalChunks, activeModel: scope.modelId, modelId: scope.modelId,
      coverage: { covered, total: rows.length }, storageUsedBytes, lastIndexed: latest ? new Date(latest) : null,
      avgChunksPerPaper: indexedPapers ? Math.round(totalChunks * 10 / indexedPapers) / 10 : 0,
      chunksWithLocation, locationCoveragePercent: totalChunks ? Math.round(chunksWithLocation * 100 / totalChunks) : 0,
    };
  }

  /** A deletion notification can arrive after Zotero has lost the parent link.
   * Check retained origins across all models, independently of today's preferences. */
  async deletedChildParents(libraryKey: string, key: string): Promise<DeletedChildParent[]> {
    if (!key || localLibraryIDFromKey(libraryKey) === null) return [];
    return this.access(async db => {
      const rows = await db.execute(`SELECT DISTINCT i.item_key, c.source_type
        FROM items i JOIN chunks c USING(item_pk)
        WHERE i.library_key=? AND (c.note_key=? OR c.attachment_key=?)`, [libraryKey, key, key]);
      return rows.map(row => ({
        libraryKey, itemKey: String(row.getResultByIndex(0)), source: row.getResultByIndex(1) as DeletedChildParent['source'],
      })).filter(id => visible(id));
    });
  }

  deleteItem(libraryKey: string, itemKey: string, condition?: 'if-trashed') {
    return this.remove({ libraryKey, itemKey }, condition ?? 'confirmed');
  }

  async delete(itemId: number) {
    const id = identityFromItem(Zotero.Items.get(itemId));
    return !!id && visible(id) && this.remove(id, 'confirmed');
  }

  deleteModelEmbeddings(modelId: string) {
    return this.mutate(async db => {
      const removed = await this.transaction(db, async () => {
        const [model] = await db.execute('SELECT model_pk FROM models WHERE model_id=?', [modelId]);
        if (!model) return 0;
        const params = [Number(model.getResultByIndex(0))];
        const [count] = await db.execute('SELECT count(*) FROM chunks WHERE model_pk=?', params);
        await db.execute('DELETE FROM chunks WHERE model_pk=?', params);
        await db.execute('DELETE FROM item_models WHERE model_pk=?', params);
        await db.execute('DELETE FROM models WHERE model_pk=?', params);
        return Number(count.getResultByIndex(0));
      });
      this.invalidate(modelId);
      return removed;
    });
  }

  clear() {
    return this.mutate(async db => {
      await this.transaction(db, async () => {
        await db.execute('DELETE FROM items');
        await db.execute('DELETE FROM models');
        await db.execute("DELETE FROM metadata WHERE key='lastIndexDurationMs'");
      });
      this.invalidate();
    });
  }

  getReclaimableBytes() {
    return this.access(db => bytes(db, 'freelist_count'));
  }

  async compactDatabase() {
    const beforeBytes = await this.access(db => bytes(db, 'page_count'));
    await this.compact();
    const afterBytes = await this.access(db => bytes(db, 'page_count'));
    return { beforeBytes, afterBytes };
  }

  getMetadata(key: string) {
    return this.access(async db => {
      const [row] = await db.execute('SELECT value FROM metadata WHERE key=?', [key]);
      return row ? String(row.getResultByIndex(0)) : null;
    });
  }

  setMetadata(key: string, value: string) {
    return this.access(async db => {
      if (key !== 'lastIndexDurationMs') throw new Error(`Unsupported v34 metadata key: ${key}`);
      await db.execute('INSERT INTO metadata(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        [key, String(value)]);
    });
  }
}
