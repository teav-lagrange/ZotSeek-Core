/**
 * Search Engine - Semantic search using cosine similarity
 * 
 * By default, MaxSim ranks each paper by its best eligible passage.
 * With returnAllChunks, passages rank individually and a paper can appear
 * more than once. In both cases topK limits the ranked rows.
 */

import { Logger, nativeLog } from '../utils/logger';
import { IVectorStore, getVectorStore } from './storage-factory';
import type { TextSourceType } from './text-source-type';
import { EmbeddingPipeline, embeddingPipeline } from './embedding-pipeline';
import { identityFromItem, localLibraryIDFromKey } from './identity-resolver';
import { itemDate, itemTitle } from '../utils/item-metadata';
import { prepareSearchLibrary } from '../utils/library-items';
import { resolveItemAccess, type ItemAccess } from './item-access';
import { getActiveModelId } from './model-registry';
import { bestChunkPerItem, ChunkMatch, countMatchingTerms } from './keyword-backfill';
import { checkResultAccess, excludedItems } from './search-scope';
import { trackSearch } from './search-activity';
import { simdShortlist } from './similarity-simd';
import { checkGeneration, IndexChangedError, indexGeneration } from './index-revision';
import type { QueryVectorProvider } from './search-recovery';
import { SearchIndexError, type CachedEmbedding } from './embedding-cache';

declare const Zotero: any;

function loadResultMetadata(rows: SearchResult[]): void {
  checkResultAccess(rows);
  for (const row of rows) {
    try {
      const item = Zotero.Items.get?.(row.itemId);
      if (!item || item.key !== row.itemKey) continue;
      row.title = itemTitle(item) || row.title;
      const year = itemDate(item)?.match(/\d{4}/);
      if (year) row.year = Number(year[0]);
      const creators = item.getCreators() || [];
      const authors = creators.filter((c: any) =>
        c.creatorType === 'author' || c.creatorType === 1 || c.creatorTypeID === 1);
      row.authors = (authors.length ? authors : creators.slice(0, 1)).map((c: any) =>
        c.lastName && c.firstName ? `${c.lastName}, ${c.firstName.charAt(0)}.` : c.lastName || c.name || ''
      ).filter(Boolean);
    } catch (error) {
      nativeLog.debug(`Search metadata unavailable for item ${row.itemId}: ${error}`);
    }
  }
}

function indexRevision() {
  return { model: getActiveModelId(), generation: indexGeneration().value };
}

function checkRevision(revision: ReturnType<typeof indexRevision>): void {
  const current = indexRevision();
  if (revision.model !== current.model) throw new SearchIndexError('Model changed during search. Please retry.');
  checkGeneration(indexGeneration(), revision.generation);
}

type Candidate = CachedEmbedding & { libraryId?: number };

export interface SearchResult {
  itemPk: number;              // Group passages within this index
  libraryKey: string;          // Stable identity together with itemKey
  itemKey: string;
  itemId?: number;             // Local Zotero ID, possibly absent or -1 when unresolved
  libraryId?: number;          // Local ID for a scoped search

  title: string;
  similarity: number;          // 0-1 cosine similarity (max across chunks, or per-chunk if returnAllChunks)
  textSource: TextSourceType;  // Stored passage type, including notes
  matchedChunkIndex?: number;  // Which chunk had the highest similarity
  chunkIndex?: number;         // Chunk index (when returnAllChunks=true)
  chunkText?: string;          // Text of the matched chunk (populated for top results only, for snippet display)
  authors?: string[];          // Optional: author names for display
  year?: number;               // Optional: publication year for display
  pageNumber?: number;         // One-based, possibly estimated without a PDF key
  paragraphIndex?: number;     // Zero-based within the page or fallback text
  noteKey?: string;            // Key of the child note the matched chunk came from
  attachmentKey?: string;
}

/** Decides whether a passage competes in a search. */
export type CandidateFilter = (candidate: {
  itemPk: number;
  itemId?: number;
  libraryKey: string;
  textSource: TextSourceType;
}) => boolean;

export interface SearchOptions {
  topK?: number;
  minSimilarity?: number;
  libraryId?: number;
  excludeItemIds?: number[];
  returnAllChunks?: boolean;  // Rank passages individually before applying topK
  /**
   * Pre-computed, L2-normalized query vector. Lets a caller that already
   * embedded the query (hybrid search, which reuses it to back-fill its keyword
   * leg) skip a second inference — a whole extra HTTP round trip on a
   * server-backed model.
   */
  queryEmbedding?: Float32Array;
  /**
   * Applied to passages before the best one per paper is chosen, so a paper
   * whose excluded passage matches best is still judged by its other ones.
   * Honoured by search() only, not by the similar-documents methods.
   */
  candidateFilter?: CandidateFilter;
}

const DEFAULT_OPTIONS: Required<Omit<SearchOptions, 'libraryId' | 'excludeItemIds' | 'queryEmbedding' | 'candidateFilter'>> = {
  topK: 20,
  minSimilarity: 0.3,
  returnAllChunks: false,
};

/**
 * Internal structure for MaxSim aggregation
 */
interface ItemSimilarity {
  itemPk: number;
  libraryKey: string;
  itemKey: string;
  itemId?: number;
  libraryId?: number;
  title: string;
  textSource: TextSourceType;
  maxSimilarity: number;
  matchedChunkIndex: number;
  pageNumber?: number;
  paragraphIndex?: number;
  noteKey?: string;
  attachmentKey?: string;
}

export class SearchEngine {
  private logger: Logger;

  constructor(
    private readonly pipeline: Pick<EmbeddingPipeline, 'isReady' | 'init' | 'embedQuery'> = embeddingPipeline,
    private store: IVectorStore | null = null,
  ) {
    this.logger = new Logger('SearchEngine');
  }

  /**
   * Initialize the search engine (pipeline and store)
   */
  async init(): Promise<void> {
    this.logger.info('Initializing search engine...');
    
    // Initialize embedding pipeline if needed
    if (!this.pipeline.isReady()) {
      this.logger.info('Initializing embedding pipeline...');
      await this.pipeline.init();
    }
    
    // Initialize vector store if needed
    const store = this.getStore();
    if (!store.isReady()) {
      this.logger.info('Initializing vector store...');
      await store.init();
    }
    
    this.logger.info('Search engine initialized');
  }

  /**
   * Check if the search engine is ready
   */
  isReady(): boolean {
    return this.pipeline.isReady();
  }

  /**
   * Get the vector store (lazy initialization)
   */
  private getStore(): IVectorStore {
    if (!this.store) {
      this.store = getVectorStore();
    }
    return this.store;
  }

  /** Resolve keyword scope without starting inference or loading vectors. */
  getIndexedLibraryKeys(keys: string[]): Promise<Set<string>> {
    return trackSearch(() => this.getStore().getIndexedLibraryKeys(keys));
  }

  /**
   * Search for papers similar to a query string
   * Filter passages before scoring, then rank papers (MaxSim) or individual passages.
   */
  async search(
    query: string, options: SearchOptions = {}, vectors?: QueryVectorProvider, includeDetails = true,
  ): Promise<SearchResult[]> {
    return trackSearch(() => this.searchInternal(query, options, vectors, includeDetails));
  }

  private async shortlist(
    sources: Float32Array[],
    candidates: ReadonlyArray<{ itemPk: number; embedding: Float32Array }>,
    options: typeof DEFAULT_OPTIONS,
    similar = false,
  ): Promise<Uint8Array | null> {
    const enabled = Zotero.Prefs.get('zotseek.simd.enabled', true) !== false;
    const keep = enabled ? await simdShortlist(sources, candidates, options, similar, async () => {
      await Zotero.Promise.delay(0);
    }) : null;
    this.logger.debug(`Scoring ${similar ? 'similar' : 'query'}: ${keep ? 'SIMD + JS' : 'JS'} (${candidates.length} passages)`);
    return keep;
  }

  private async searchInternal(
    query: string, options: SearchOptions, vectors: QueryVectorProvider | undefined, includeDetails: boolean,
  ): Promise<SearchResult[]> {
    const opts = { ...DEFAULT_OPTIONS, ...options };

    this.logger.info('Semantic search started');
    const startTime = Date.now();

    const queryFloat32 = opts.queryEmbedding ?? (await this.embedQueryNormalized(query, vectors));

    const excludeSet = await excludedItems(opts.libraryId, opts.excludeItemIds);
    const revision = indexRevision();
    let embeddings = await this.loadCandidateEmbeddings(opts.libraryId);
    checkRevision(revision);

    // Local ID exclusions apply only to resolved items.
    if (excludeSet.size) {
      embeddings = embeddings.filter(
        e => e.itemId === undefined || e.itemId < 0 || !excludeSet.has(e.itemId)
      );
    }

    if (opts.candidateFilter) {
      embeddings = embeddings.filter(opts.candidateFilter);
    }

    // The accelerator only rules out rows. Scores, ties and excerpts always
    // use the same JavaScript calculation, including at the threshold.
    const keep = await this.shortlist([queryFloat32], embeddings, opts);
    // Compute results: either all chunks or MaxSim aggregation
    let results: SearchResult[];
    if (opts.returnAllChunks) {
      // Return all matching chunks (for location/paragraph-level results)
      results = this.computeAllChunkResultsFloat32(queryFloat32, embeddings, opts.minSimilarity, keep);
    } else {
      // Use MaxSim aggregation (one result per document with best chunk)
      results = this.computeMaxSimResultsFloat32(queryFloat32, embeddings, opts.minSimilarity, keep);
    }

    // Sort by similarity (descending) and take top K
    results.sort((a, b) => b.similarity - a.similarity);
    const topResults = results.slice(0, opts.topK);

    // Enrich the visible results with the matched chunk's text (for snippet display).
    // Only the top K rows need it, so this is a small, bounded batch fetch — we
    // deliberately keep chunk_text out of the in-memory embedding cache to avoid
    // bloating RAM on large libraries.
    checkRevision(revision);
    if (includeDetails) {
      await this.populateChunkText(topResults, revision.model);
      loadResultMetadata(topResults);
      checkRevision(revision);
    } else {
      checkResultAccess(topResults);
    }

    const searchTime = Date.now() - startTime;
    this.logger.info(`Found ${topResults.length} results in ${searchTime}ms`);

    return topResults;
  }

  /**
   * Find papers similar to a given paper, by local Zotero item ID.
   *
   * Resolves the local item to its stable identity (libraryKey + itemKey) and
   * checks that it still maps to the requested local ID on each lookup.
   */
  async findSimilar(itemId: number, options: SearchOptions = {}): Promise<SearchResult[]> {
    const item = Zotero.Items.get(itemId);
    if (!item) {
      throw new Error(`findSimilar: item ${itemId} not in Zotero`);
    }
    const identity = identityFromItem(item);
    if (!identity) {
      throw new Error(`findSimilar: unable to resolve identity for item ${itemId}`);
    }
    return trackSearch(() => this.findSimilarByIdentityInternal(identity.libraryKey, identity.itemKey, options, itemId));
  }

  /**
   * Find papers similar to a source paper identified by (libraryKey, itemKey).
   * Uses MaxSim aggregation: returns max similarity across all chunks per document.
   *
   * This is the identity-keyed entry point for "similar documents". Source paper
   * lookups require a live parent before reading any indexed passage.
   */
  async findSimilarByIdentity(
    libraryKey: string,
    itemKey: string,
    options: SearchOptions = {}
  ): Promise<SearchResult[]> {
    return trackSearch(() => this.findSimilarByIdentityInternal(libraryKey, itemKey, options));
  }

  private async findSimilarByIdentityInternal(
    libraryKey: string,
    itemKey: string,
    options: SearchOptions,
    requestedId?: number,
  ): Promise<SearchResult[]> {
    const source = { libraryKey, itemKey };
    const requireSource = () => {
      const access = resolveItemAccess(source);
      if (access.state !== 'ready' || (requestedId !== undefined && requestedId !== access.itemId)) {
        throw new Error(`Paper (${libraryKey}, ${itemKey}) not indexed`);
      }
      return access.itemId;
    };
    const sourceLibrary = localLibraryIDFromKey(libraryKey);
    if (sourceLibrary !== null) await prepareSearchLibrary(sourceLibrary);
    const sourceItemId = requireSource();

    const store = this.getStore();

    // Ensure store is initialized
    if (!store.isReady()) {
      this.logger.info('Store not ready, initializing...');
      await store.init();
      if (requireSource() !== sourceItemId) throw new IndexChangedError();
    }

    const revision = indexRevision();
    const sourceChunks = await store.getItemChunksByIdentity(libraryKey, itemKey);
    checkRevision(revision);
    // The active-model SELECT includes single-chunk papers. A second lookup
    // cannot supply another source without crossing a model or index revision.
    if (!sourceChunks.length) throw new Error(`Paper (${libraryKey}, ${itemKey}) not indexed`);

    // Validate source chunks
    const validSourceChunks = sourceChunks.filter(c =>
      c.embedding && Array.isArray(c.embedding) && c.embedding.length > 0
    );

    if (validSourceChunks.length === 0) {
      throw new Error(`Paper (${libraryKey}, ${itemKey}) has no valid embedding chunks`);
    }

    this.logger.debug(`Source paper has ${validSourceChunks.length} valid chunks`);

    const excludeItemIds = [...(options.excludeItemIds || []), sourceItemId];
    const opts = { ...DEFAULT_OPTIONS, ...options, excludeItemIds };

    const excludeSet = await excludedItems(opts.libraryId, excludeItemIds);
    let embeddings = await this.loadCandidateEmbeddings(opts.libraryId);
    checkRevision(revision);
    if (requireSource() !== sourceItemId) throw new IndexChangedError();
    embeddings = embeddings.filter(e => {
      if (e.libraryKey === libraryKey && e.itemKey === itemKey) return false;
      if (e.itemId !== undefined && e.itemId >= 0 && excludeSet.has(e.itemId)) return false;
      return true;
    });

    // Filter out invalid embeddings (shouldn't happen with cached data)
    const validEmbeddings = embeddings.filter(e => e.embedding && e.embedding.length > 0);

    // Convert source chunks to normalized Float32Arrays
    const sourceFloat32Chunks = validSourceChunks.map(chunk => {
      const float32 = new Float32Array(chunk.embedding);
      let norm = 0;
      for (let i = 0; i < float32.length; i++) {
        norm += float32[i] * float32[i];
      }
      norm = Math.sqrt(norm);
      if (norm > 0) {
        for (let i = 0; i < float32.length; i++) {
          float32[i] /= norm;
        }
      }
      return float32;
    });

    // MaxSim across both sets of passages, grouped by the index parent.
    const itemResults = new Map<number, ItemSimilarity>();

    const keep = await this.shortlist(sourceFloat32Chunks, validEmbeddings,
      { ...opts, returnAllChunks: false }, true);
    for (const [index, targetChunk] of validEmbeddings.entries()) {
      // Retain first-seen document order even if its first chunk was pruned.
      let maxSim = -Infinity;
      if (!keep || keep[index]) {
        maxSim = 0;
        for (const sourceFloat32 of sourceFloat32Chunks) {
          const sim = this.dotProductFloat32(sourceFloat32, targetChunk.embedding);
          if (sim > maxSim) maxSim = sim;
        }
      }

      const existing = itemResults.get(targetChunk.itemPk);
      if (!existing || maxSim > existing.maxSimilarity) {
        itemResults.set(targetChunk.itemPk, {
          itemPk: targetChunk.itemPk,
          libraryKey: targetChunk.libraryKey,
          itemKey: targetChunk.itemKey,
          itemId: targetChunk.itemId,
          libraryId: targetChunk.libraryId,
          title: targetChunk.title,
          textSource: targetChunk.textSource,
          maxSimilarity: maxSim,
          matchedChunkIndex: targetChunk.chunkIndex ?? 0,
        });
      }
    }

    const results: SearchResult[] = [];
    for (const item of itemResults.values()) {
      if (item.maxSimilarity >= opts.minSimilarity) {
        results.push({
          itemPk: item.itemPk,
          libraryKey: item.libraryKey,
          itemKey: item.itemKey,
          itemId: item.itemId,
          libraryId: item.libraryId,
          title: item.title,
          similarity: item.maxSimilarity,
          textSource: item.textSource,
          matchedChunkIndex: item.matchedChunkIndex,
        });
      }
    }

    results.sort((a, b) => b.similarity - a.similarity);
    const topResults = results.slice(0, opts.topK);

    if (requireSource() !== sourceItemId) throw new IndexChangedError();
    loadResultMetadata(topResults);
    checkRevision(revision);
    this.logger.info(`Found ${topResults.length} similar papers`);

    return topResults;
  }

  /**
   * Compute MaxSim results with Float32Array for optimal performance
   * Expects pre-normalized vectors for fast dot product computation
   */
  private computeMaxSimResultsFloat32(
    queryEmbedding: Float32Array,
    embeddings: Candidate[],
    minSimilarity: number,
    keep: Uint8Array | null,
  ): SearchResult[] {
    const itemResults = new Map<number, ItemSimilarity>();

    for (const [index, chunk] of embeddings.entries()) {
      if (!chunk.embedding || chunk.embedding.length === 0) {
        continue;
      }

      // Keep the first occurrence of each item in the map for stable ties.
      const similarity = keep && !keep[index] ? -Infinity : this.dotProductFloat32(queryEmbedding, chunk.embedding);

      // MaxSim: keep only the highest similarity per item (keyed by itemPk)
      const existing = itemResults.get(chunk.itemPk);
      if (!existing || similarity > existing.maxSimilarity) {
        itemResults.set(chunk.itemPk, {
          itemPk: chunk.itemPk,
          libraryKey: chunk.libraryKey,
          itemKey: chunk.itemKey,
          itemId: chunk.itemId,
          libraryId: chunk.libraryId,
          title: chunk.title,
          textSource: chunk.textSource,
          maxSimilarity: similarity,
          matchedChunkIndex: chunk.chunkIndex,
          pageNumber: chunk.pageNumber,
          paragraphIndex: chunk.paragraphIndex,
          noteKey: chunk.noteKey,
          attachmentKey: chunk.attachmentKey,
        });
      }
    }

    const results: SearchResult[] = [];
    for (const item of itemResults.values()) {
      if (item.maxSimilarity >= minSimilarity) {
        results.push({
          itemPk: item.itemPk,
          libraryKey: item.libraryKey,
          itemKey: item.itemKey,
          itemId: item.itemId,
          libraryId: item.libraryId,
          title: item.title,
          similarity: item.maxSimilarity,
          textSource: item.textSource,
          matchedChunkIndex: item.matchedChunkIndex,
          pageNumber: item.pageNumber,
          paragraphIndex: item.paragraphIndex,
          noteKey: item.noteKey,
          attachmentKey: item.attachmentKey,
        });
      }
    }

    return results;
  }

  /**
   * Compute ALL chunk results (no aggregation) with Float32Array
   * Returns every matching chunk with its individual score and location
   * Used for "By Location" mode in parent-child retrieval
   */
  private computeAllChunkResultsFloat32(
    queryEmbedding: Float32Array,
    embeddings: Candidate[],
    minSimilarity: number,
    keep: Uint8Array | null,
  ): SearchResult[] {
    const results: SearchResult[] = [];

    for (const [index, chunk] of embeddings.entries()) {
      if (!chunk.embedding || chunk.embedding.length === 0) {
        continue;
      }

      if (keep && !keep[index]) continue;
      const similarity = this.dotProductFloat32(queryEmbedding, chunk.embedding);

      if (similarity >= minSimilarity) {
        results.push({
          itemPk: chunk.itemPk,
          libraryKey: chunk.libraryKey,
          itemKey: chunk.itemKey,
          itemId: chunk.itemId,
          libraryId: chunk.libraryId,
          title: chunk.title,
          similarity,
          textSource: chunk.textSource,
          chunkIndex: chunk.chunkIndex,
          matchedChunkIndex: chunk.chunkIndex,
          pageNumber: chunk.pageNumber,
          paragraphIndex: chunk.paragraphIndex,
          noteKey: chunk.noteKey,
          attachmentKey: chunk.attachmentKey,
        });
      }
    }

    return results;
  }

  /** All search modes use the same normalized, model-scoped candidate cache. */
  private async loadCandidateEmbeddings(libraryId?: number): Promise<Candidate[]> {
    const model = getActiveModelId();
    try {
      const generation = indexGeneration().value;
      const rows = await this.getStore().getAllCached(libraryId, model, generation);
      checkGeneration(indexGeneration(), generation);
      if (model !== getActiveModelId()) throw new SearchIndexError('Model changed during search. Please retry.');
      // Scope the shared cache before any exclusion, SIMD shortlist or top K.
      // Resolve each parent once per read, even for long documents.
      const keys = new Set(rows.map(row => row.libraryKey));
      await Promise.all([...keys].map(key => {
        const id = localLibraryIDFromKey(key);
        return id === null ? false : prepareSearchLibrary(id);
      }));
      const parents = new Map<number, ItemAccess>();
      const visible: Candidate[] = [];
      for (const row of rows) {
        let access = parents.get(row.itemPk);
        if (!access) {
          access = resolveItemAccess(row);
          parents.set(row.itemPk, access);
        }
        if (access.state !== 'ready' || (libraryId !== undefined && access.libraryId !== libraryId)) continue;
        if (libraryId === undefined && row.itemId === access.itemId) visible.push(row);
        else visible.push({ ...row, itemId: access.itemId, libraryId });
      }
      return visible;
    } catch (error) {
      if (error instanceof SearchIndexError) throw error;
      throw new SearchIndexError(`Could not read the search index: ${error}`);
    }
  }

  /**
   * Embed a search query and return it L2-normalized, so a dot product against
   * a stored chunk vector is the cosine similarity.
   */
  async embedQueryNormalized(query: string, vectors?: QueryVectorProvider): Promise<Float32Array> {
    const embed = () => this.computeQueryVector(query);
    return vectors ? vectors(query, embed) : embed();
  }

  private async computeQueryVector(query: string): Promise<Float32Array> {
    // Auto-initialize pipeline if needed (supports cold-start from API)
    if (!this.pipeline.isReady()) {
      this.logger.info('Auto-initializing embedding pipeline for search...');
      await this.pipeline.init();
    }

    // Use embedQuery for search queries (applies search_query: prefix)
    const requested = getActiveModelId();
    const { embedding, modelId } = await this.pipeline.embedQuery(query);
    if (modelId !== requested || modelId !== getActiveModelId()) {
      throw new SearchIndexError('Unexpected query model. Please retry.');
    }

    const vector = new Float32Array(embedding);
    let norm = 0;
    for (let i = 0; i < vector.length; i++) {
      norm += vector[i] * vector[i];
    }
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let i = 0; i < vector.length; i++) {
        vector[i] /= norm;
      }
    }
    return vector;
  }

  /**
   * Choose a passage for each keyword-only hit with active-model vectors.
   * Reuse the query vector without another inference or similarity cutoff.
   * With terms, read matching text from SQLite for the requested items and
   * prefer the most distinct terms. Cosine breaks ties and decides alone
   * when no term matches.
   */
  async scoreItems(
    queryEmbedding: Float32Array,
    itemIds: number[],
    options: { libraryId?: number; terms?: string[] } = {}
  ): Promise<Map<number, ChunkMatch>> {
    if (itemIds.length === 0) return new Map();
    return trackSearch(() => this.scoreItemsInternal(queryEmbedding, itemIds, options));
  }

  private async scoreItemsInternal(
    queryEmbedding: Float32Array,
    itemIds: number[],
    options: { libraryId?: number; terms?: string[] }
  ): Promise<Map<number, ChunkMatch>> {

    const wanted = new Set(itemIds);
    const revision = indexRevision();
    const embeddings = await this.loadCandidateEmbeddings(options.libraryId);
    checkRevision(revision);
    const candidates = embeddings.filter(e => e.itemId !== undefined && wanted.has(e.itemId));

    const termHits = await this.countTermHits(candidates, revision.model, options.terms);

    checkRevision(revision);
    checkResultAccess(candidates);
    return bestChunkPerItem(queryEmbedding, candidates, wanted, { termHits });
  }

  /**
   * Count, per candidate chunk, how many distinct query terms its text
   * contains.
   *
   * Only the chunks of the items being scored are read, and only those that
   * literally contain a term come back, so this is a small query however large
   * the index is. Returns undefined when there is nothing to match, which
   * leaves the ranking as plain MaxSim.
   */
  private async countTermHits(
    candidates: Array<{ itemPk: number }>,
    modelId: string,
    terms?: string[]
  ): Promise<Map<string, number> | undefined> {
    if (!terms || terms.length === 0 || candidates.length === 0) return undefined;

    const store = this.getStore();
    if (typeof store.getChunkTextsContaining !== 'function') return undefined;

    const itemPks = Array.from(new Set(candidates.map(c => c.itemPk).filter(pk => pk !== undefined)));
    if (itemPks.length === 0) return undefined;

    let texts: Map<string, string>;
    try {
      texts = await store.getChunkTextsContaining(itemPks, terms, modelId);
    } catch (e) {
      if (e instanceof IndexChangedError) throw e;
      this.logger.debug(`countTermHits failed (non-fatal): ${e}`);
      return undefined;
    }

    const hits = new Map<string, number>();
    for (const [key, text] of texts) {
      const count = countMatchingTerms(text, terms);
      if (count > 0) hits.set(key, count);
    }
    return hits;
  }

  /**
   * Batch-fetch chunk texts by (itemPk, chunkIndex). Best-effort: a store that
   * cannot serve them yields an empty map rather than failing the search.
   */
  async fetchChunkTexts(
    pairs: Array<{ itemPk: number; chunkIndex: number }>, modelId = getActiveModelId(),
  ): Promise<Map<string, string>> {
    if (pairs.length === 0) return new Map();
    const store = this.getStore();
    if (typeof store.getChunkTexts !== 'function') return new Map();
    try {
      return await trackSearch(() => store.getChunkTexts(pairs, modelId));
    } catch (e) {
      if (e instanceof IndexChangedError) throw e;
      this.logger.debug(`fetchChunkTexts failed (non-fatal): ${e}`);
      return new Map();
    }
  }

  /**
   * Fill in `chunkText` on the given results by batch-fetching the matched
   * chunk's text from the store. Best-effort: failures leave chunkText
   * undefined (the UI simply shows no snippet for that row).
   */
  private async populateChunkText(results: SearchResult[], modelId: string): Promise<void> {
    if (results.length === 0) return;

    const store = this.getStore();
    if (typeof store.getChunkTexts !== 'function') return;

    const pairs = results
      .map(r => ({ itemPk: r.itemPk, chunkIndex: r.matchedChunkIndex }))
      .filter((p): p is { itemPk: number; chunkIndex: number } => p.chunkIndex !== undefined);
    if (pairs.length === 0) return;

    try {
      const texts = await store.getChunkTexts(pairs, modelId);
      for (const r of results) {
        if (r.matchedChunkIndex === undefined) continue;
        const text = texts.get(`${r.itemPk}:${r.matchedChunkIndex}`);
        if (text) r.chunkText = text;
      }
    } catch (e) {
      if (e instanceof IndexChangedError) throw e;
      this.logger.debug(`populateChunkText failed (non-fatal): ${e}`);
    }
  }

  /**
   * Optimized dot product for normalized Float32Arrays
   * Since vectors are pre-normalized, dot product equals cosine similarity
   */
  private dotProductFloat32(a: Float32Array, b: Float32Array): number {
    if (a.length !== b.length) {
      this.logger.error(`Vectors must have the same length (a=${a.length}, b=${b.length})`);
      return 0;
    }

    let dotProduct = 0;
    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
    }

    return dotProduct;
  }

  /**
   * Get search statistics
   */
  async getStats(): Promise<{ indexedPapers: number; modelId: string }> {
    const store = this.getStore();
    const stats = await store.getStats();
    return {
      indexedPapers: stats.indexedPapers,
      modelId: stats.modelId,
    };
  }
}

// Singleton instance
export const searchEngine = new SearchEngine();
