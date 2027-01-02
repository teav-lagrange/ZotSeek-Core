import { getActiveModelId } from './model-registry';
import { checkResultAccess, collectionLibrary, eligibleCandidates, excludeBooks, keywordMatches } from './search-scope';
import { nativeLog } from '../utils/logger';
/**
 * Hybrid Search - Combines semantic search with Zotero keyword search
 *
 * Uses Reciprocal Rank Fusion (RRF) to merge results from:
 * 1. Semantic search (embedding similarity)
 * 2. Zotero's built-in quick search (keywords, metadata)
 *
 * This addresses limitations of pure semantic search:
 * - Author names: "Smith 2023" → keyword search finds the author
 * - Acronyms: "RLHF" → keyword matches exact term
 * - Technical terms: "p < 0.05" → keyword captures exact notation
 * - Zotero metadata: tags, collections, item types
 */

import { Logger } from '../utils/logger';
import { SearchEngine, SearchResult } from './search-engine';
import { resolveItemAccess } from './item-access';
import { identityFromItem, type StableIdentity } from './identity-resolver';
import { IndexChangedError } from './index-revision';
import { SearchIndexError } from './embedding-cache';
import type { QueryVectorProvider } from './search-recovery';
import type { TextSourceType } from './text-source-type';
import { ChunkMatch, keywordTerms } from './keyword-backfill';
import { KeywordMatchFacts, resolveKeywordMatches } from './keyword-parents';
import {
  AnnotationCandidate,
  AnnotationChoice,
  AnnotationEvidence,
  annotationPageNumber,
  annotationSnippet,
  annotationWins,
  chooseAnnotationEvidence,
} from './keyword-annotations';
import { itemDate, itemTitle } from '../utils/item-metadata';

declare const Zotero: any;

export interface HybridSearchResult {
  /** Internal ranking identity. The public service removes this before returning results. */
  libraryKey?: string;
  itemId: number;
  itemKey: string;
  title: string;
  creators: string;
  year: number;

  // Scores from different sources
  semanticScore: number | null;    // Cosine similarity (0-1)
  keywordScore: number | null;     // Normalized keyword relevance

  // Combined score
  rrfScore: number;                // RRF combined score

  // Rank information (for debugging/display)
  semanticRank: number | null;
  keywordRank: number | null;

  // Engines that retrieved the hit, independent of any later excerpt scoring.
  source: 'both' | 'semantic' | 'keyword';

  // Original text source from semantic search (e.g., 'methods', 'findings', 'summary')
  textSource?: TextSourceType;

  // Chunk identification (for all-chunks mode)
  chunkIndex?: number;        // Chunk index within the item

  // Text of the matched chunk (top results only) — for snippet display on hover
  chunkText?: string;

  // Location information from matched chunk
  pageNumber?: number;        // One-based, possibly estimated without a PDF key
  paragraphIndex?: number;    // Zero-based within the page or fallback text
  noteKey?: string;           // Key of the child note the matched chunk came from
  annotationKey?: string;     // Key of the annotation a keyword hit came from (textSource 'annotation')
  attachmentKey?: string;     // Source of a PDF passage or annotation

  // Multi-query scores (for tooltip display in multi-query search)
  combinedScore?: number;    // Overall relevance across boxes, including literal matches
  queryScores?: number[];     // Individual scores from each query
}

type SemanticHit = Pick<HybridSearchResult,
  'itemId' | 'textSource' | 'chunkIndex' | 'chunkText' | 'pageNumber' | 'paragraphIndex' | 'noteKey' | 'attachmentKey'
> & StableIdentity & { score: number; itemPk: number };

/** A combined search selects rows before fetching excerpts or metadata. */
export type SearchDetails = (rows: HybridSearchResult[]) => Promise<void>;
type DeferSearchDetails = (load: SearchDetails) => void;

export interface HybridSearchOptions {
  // How many results to fetch from each source before fusion
  semanticTopK?: number;      // Default: 50
  keywordTopK?: number;       // Default: 50

  // Final results limit
  finalTopK?: number;         // Default: 20

  // RRF constant (higher = more weight to lower ranks)
  rrfK?: number;              // Default: 60

  // Minimum semantic similarity to include. Applies to the semantic leg only:
  // a keyword match is evidence in its own right and is never rejected for
  // scoring low against the query vector.
  minSimilarity?: number;     // Default: 0.3

  // Weight balance (0 = keyword only, 1 = semantic only)
  semanticWeight?: number;    // Default: 0.5 (equal weight)

  // Scope
  collectionId?: number;      // Limit to collection
  libraryId?: number;         // Limit to library
  excludeItemId?: number;     // Omit the source paper before ranking

  // Search mode override
  mode?: 'hybrid' | 'semantic' | 'keyword';

  // Return all chunks instead of MaxSim aggregation (for location-level results)
  returnAllChunks?: boolean;  // Default: false
}

type SearchSettings = typeof DEFAULT_OPTIONS & HybridSearchOptions;

const DEFAULT_OPTIONS = {
  semanticTopK: 50,
  keywordTopK: 50,
  finalTopK: 20,
  rrfK: 60,
  minSimilarity: 0.3,
  semanticWeight: 0.5,
  returnAllChunks: false,
};

export interface QueryAnalysis {
  semanticWeight: number;
  reasoning: string;
  detectedPatterns: string[];
}

/** One item the keyword leg found, with the annotation that matched, if one did. */
interface KeywordHit extends StableIdentity {
  itemId: number;
  score: number;
  annotation?: AnnotationChoice;
}

/**
 * Ceiling on how many resolved items from each library enter keyword scoring.
 *
 * Everything resolved is scored, because Zotero returns its matches in no
 * particular order of relevance: capping earlier would decide the result set by
 * match order rather than by score, and a query whose full-text matches come
 * first would lose its title matches entirely. This is only a safety valve for
 * a pathological query on a very large library; scoring 3,000 items costs
 * ~15 ms, since the items are already in Zotero's cache.
 */
const MAX_KEYWORD_CANDIDATES = 5000;

/**
 * Ask Zotero what each keyword match is, so the matches can be resolved to the
 * items that own them.
 *
 * Module-level rather than a class method: it needs no `this`, and class
 * methods added to the plugin's classes have been unreliable under the esbuild
 * IIFE bundle in SpiderMonkey.
 */
async function describeKeywordMatches(
  matchedIds: number[], libraryId: number, parents: Map<number, StableIdentity>,
): Promise<KeywordMatchFacts[]> {
  const facts: KeywordMatchFacts[] = [];
  if (!matchedIds || matchedIds.length === 0) return facts;

  // One batched load: a broad query can match thousands of attachments, and a
  // getAsync per id would cost more than the search itself.
  const items = (await Zotero.Items.getAsync(matchedIds)) || [];

  const byId = new Map<number, any>();
  for (const item of items) {
    if (item && typeof item.id === 'number') byId.set(item.id, item);
  }

  // Iterate the search's own order, which the relevance scoring below builds on.
  for (const id of matchedIds) {
    const item = byId.get(id);
    if (!item) continue;
    try {
      const isRegularItem = typeof item.isRegularItem === 'function' ? item.isRegularItem() : true;
      // topLevelItem, not parentItem: an annotation hangs off an attachment,
      // and what matters is the paper at the top of that chain.
      const owner = isRegularItem ? null : item.topLevelItem;
      const parent = owner || item;
      if (parent.libraryID !== libraryId || item.libraryID !== libraryId) continue;
      if (!parents.has(parent.id)) {
        const identity = identityFromItem(parent);
        if (!identity) continue;
        const access = resolveItemAccess(identity);
        if (access.state !== 'ready' || access.itemId !== parent.id) continue;
        parents.set(parent.id, identity);
      }
      facts.push({
        itemId: id,
        itemType: item.itemType,
        isRegularItem,
        owner: owner && owner.id !== id ? { itemId: owner.id, itemType: owner.itemType } : null,
        annotation: item.itemType === 'annotation' ? describeAnnotation(item) : undefined,
      });
    } catch (e) {
      nativeLog.debug(`HybridSearch Could not describe match ${id}: ${(e as any)?.message || e}`);
    }
  }

  return facts;
}

/**
 * What a matched annotation says and where it lives, so the result it is
 * credited to can show it and open it (issue #65). Undefined when the annotation has
 * no attachment key to open it by.
 */
function describeAnnotation(item: any): AnnotationEvidence | undefined {
  const attachmentKey = item.parentKey;
  if (!attachmentKey) return undefined;
  return {
    annotationKey: item.key,
    attachmentKey,
    comment: item.annotationComment || '',
    text: item.annotationText || '',
    pageNumber: annotationPageNumber(item.annotationPosition),
  };
}

/**
 * Make an annotation the excerpt of a keyword hit, replacing whatever passage
 * the back-fill chose. The passage's location goes with it, since it no longer
 * describes what is shown; the back-filled similarity stays, as the score of
 * the paper against the query.
 */
function showAnnotation(result: HybridSearchResult, evidence: AnnotationEvidence): void {
  result.chunkText = annotationSnippet(evidence);
  result.textSource = 'annotation';
  result.pageNumber = evidence.pageNumber;
  result.annotationKey = evidence.annotationKey;
  result.attachmentKey = evidence.attachmentKey;
  delete result.chunkIndex;
  delete result.paragraphIndex;
  delete result.noteKey;
}

/**
 * Hybrid Search Engine
 * Combines semantic and keyword search using Reciprocal Rank Fusion
 */
export class HybridSearchEngine {
  private logger: Logger;
  private semanticSearch: SearchEngine;

  constructor(semanticSearchEngine: SearchEngine) {
    this.logger = new Logger('HybridSearch');
    this.semanticSearch = semanticSearchEngine;
  }

  /**
   * Perform hybrid search combining semantic and keyword results
   */
  async search(
    query: string, options: HybridSearchOptions = {}, vectors?: QueryVectorProvider, deferDetails?: DeferSearchDetails,
  ): Promise<HybridSearchResult[]> {
    const opts = { ...DEFAULT_OPTIONS, ...options };
    opts.semanticTopK = Math.max(opts.semanticTopK, opts.finalTopK);
    opts.keywordTopK = Math.max(opts.keywordTopK, opts.finalTopK);

    if (opts.collectionId !== undefined) {
      const library = await collectionLibrary(opts.collectionId, opts.libraryId);
      if (library === null) return [];
      opts.libraryId = library;
    }
    this.logger.info('Hybrid search started');

    // Handle mode overrides
    if (opts.mode === 'semantic') {
      return this.semanticOnlySearch(query, opts, vectors, deferDetails);
    } else if (opts.mode === 'keyword') {
      return this.keywordOnlySearch(query, opts, deferDetails);
    }

    // Embed the query once. The semantic leg needs it, and so does the keyword
    // back-fill below; embedding twice would double the inference cost.
    const modelId = getActiveModelId();
    const queryEmbedding = await this.semanticSearch.embedQueryNormalized(query, vectors);

    // Run both searches in parallel
    const [semanticResults, keywordResults] = await Promise.all([
      this.semanticSearchQuery(query, opts, queryEmbedding, undefined, !deferDetails),
      this.keywordSearchQuery(query, opts),
    ]);

    this.logger.info(`Got ${semanticResults.length} semantic, ${keywordResults.length} keyword results`);

    checkResultAccess(semanticResults);
    checkResultAccess(keywordResults);
    // Fuse results using RRF
    const fusedResults = this.reciprocalRankFusion(
      semanticResults,
      keywordResults,
      opts
    );

    // No threshold pass over the fused set. `minSimilarity` is applied where it
    // means something: at source, inside the semantic leg (`semanticSearchQuery`
    // passes it to `SearchEngine.search`, which drops sub-threshold items before
    // returning). So every `semantic` and `both` result here has already cleared
    // the bar, and the only rows a post-fusion filter could ever reject are the
    // keyword-only ones.
    //
    // Judging those by a similarity is the wrong test. A keyword hit exists
    // because the query string is literally present in the item; its back-filled
    // cosine measures how close the item's *meaning* is to the query, which for a
    // rare literal such as a conference acronym is close to noise. Gating on that
    // number discarded the strongest evidence there was: at the default 70%
    // threshold the keyword half of hybrid search was effectively switched off,
    // and a query like "RCIS 2025" returned nothing at all. This reverses that
    // part of issue #44; the rest of it (back-filled chunks, exposed component
    // scores) stands.
    const top = fusedResults.slice(0, opts.finalTopK);

    const load: SearchDetails = async rows => {
      const backfilled = await this.backfillKeywordHits(rows, query, queryEmbedding, opts);
      const annotations = new Map<number, AnnotationChoice>();
      for (const r of keywordResults) {
        if (r.annotation) annotations.set(r.itemId, r.annotation);
      }
      for (const result of rows) {
        if (result.source !== 'keyword') continue;
        const choice = annotations.get(result.itemId);
        if (choice && annotationWins(choice, backfilled.get(result.itemId)?.termHits)) {
          showAnnotation(result, choice.evidence);
        }
      }

      await Promise.all([
        this.populateItemMetadata(rows),
        this.populatePassageText(rows, backfilled, modelId),
        deferDetails ? this.populateScoredPassageText(rows, semanticResults, modelId) : undefined,
      ]);
    };
    if (deferDetails) deferDetails(load);
    else await load(top);

    return top;
  }

  /**
   * Enrich keyword-only hits with a passage from the active model when available.
   * scoreItems prioritizes term coverage over cosine. The extra score changes
   * neither the retrieval source nor the decision to keep the hit.
   *
   * @returns the matched chunk per item ID, for the chunk-text fetch afterwards.
   */
  private async backfillKeywordHits(
    results: HybridSearchResult[],
    query: string,
    queryEmbedding: Float32Array,
    opts: SearchSettings
  ): Promise<Map<number, ChunkMatch>> {
    const needing = results.filter(
      r => r.semanticScore === null && typeof r.itemId === 'number' && r.itemId > 0
    );
    if (needing.length === 0) return new Map();

    let matches: Map<number, ChunkMatch>;
    try {
      matches = await this.semanticSearch.scoreItems(
        queryEmbedding,
        needing.map(r => r.itemId),
        { libraryId: opts.libraryId, terms: keywordTerms(query) }
      );
    } catch (e) {
      if (e instanceof SearchIndexError) throw e;
      // A failed back-fill must not fail the search: results simply stay as
      // they were before the fix.
      this.logger.error('Keyword back-fill failed:', e);
      return new Map();
    }

    for (const result of needing) {
      const match = matches.get(result.itemId);
      if (!match) continue;
      result.semanticScore = match.similarity;
      result.chunkIndex = match.chunkIndex;
      if (match.textSource !== undefined) result.textSource = match.textSource;
      if (match.pageNumber !== undefined) result.pageNumber = match.pageNumber;
      if (match.paragraphIndex !== undefined) result.paragraphIndex = match.paragraphIndex;
      if (match.noteKey !== undefined) result.noteKey = match.noteKey;
      if (match.attachmentKey !== undefined) result.attachmentKey = match.attachmentKey;
    }

    this.logger.info(`Back-filled ${matches.size}/${needing.length} keyword-only hits`);
    return matches;
  }

  /**
   * Fetch the chunk text for back-filled results, so they have a snippet to
   * show and an agent has something to quote.
   *
   * Fetch the selected passages in batches after applying the result limit.
   */
  private async populatePassageText(
    results: HybridSearchResult[],
    matches: ReadonlyMap<number, { itemPk?: number; chunkIndex?: number }>,
    modelId: string,
  ): Promise<void> {
    if (matches.size === 0) return;

    const pending: Array<{ result: HybridSearchResult; itemPk: number; chunkIndex: number }> = [];
    for (const result of results) {
      if (result.chunkText) continue;
      const match = matches.get(result.itemId);
      if (match?.itemPk === undefined || match.chunkIndex === undefined) continue;
      pending.push({ result, itemPk: match.itemPk, chunkIndex: match.chunkIndex });
    }
    if (pending.length === 0) return;

    const texts = await this.semanticSearch.fetchChunkTexts(
      pending.map(p => ({ itemPk: p.itemPk, chunkIndex: p.chunkIndex })), modelId
    );
    for (const p of pending) {
      const text = texts.get(`${p.itemPk}:${p.chunkIndex}`);
      if (text) p.result.chunkText = text;
    }
  }

  private async populateScoredPassageText(
    rows: HybridSearchResult[], hits: SemanticHit[], modelId: string,
  ): Promise<void> {
    if (!rows.length) return;
    const selected = rows.filter(row => row.source !== 'keyword');
    const ids = new Set(selected.map(row => row.itemId));
    const matches = new Map(hits.filter(hit => ids.has(hit.itemId)).map(hit => [hit.itemId, hit]));
    await this.populatePassageText(selected, matches, modelId);
  }

  /**
   * Semantic-only search (converts to HybridSearchResult format)
   */
  private async semanticOnlySearch(
    query: string,
    opts: SearchSettings,
    vectors?: QueryVectorProvider,
    deferDetails?: DeferSearchDetails,
  ): Promise<HybridSearchResult[]> {
    const modelId = getActiveModelId();
    const results = await this.semanticSearchQuery(query, opts, undefined, vectors, !deferDetails);

    const hybridResults: HybridSearchResult[] = results.map((r, index) => ({
      itemId: r.itemId,
      itemKey: r.itemKey,
      libraryKey: r.libraryKey,
      title: '',
      creators: '',
      year: 0,
      semanticScore: r.score,
      keywordScore: null,
      rrfScore: r.score, // Use raw score for semantic-only
      semanticRank: index + 1,
      keywordRank: null,
      source: 'semantic' as const,
      textSource: r.textSource,
      chunkIndex: r.chunkIndex,
      chunkText: r.chunkText,
      pageNumber: r.pageNumber,
      paragraphIndex: r.paragraphIndex,
      noteKey: r.noteKey,
      attachmentKey: r.attachmentKey,
    }));

    const top = hybridResults.slice(0, opts.finalTopK);
    if (deferDetails) deferDetails(async rows => {
      await Promise.all([this.populateItemMetadata(rows), this.populateScoredPassageText(rows, results, modelId)]);
    });
    else await this.populateItemMetadata(top);
    return top;
  }

  /**
   * Keyword-only search (converts to HybridSearchResult format)
   */
  private async keywordOnlySearch(
    query: string,
    opts: SearchSettings,
    deferDetails?: DeferSearchDetails,
  ): Promise<HybridSearchResult[]> {
    const results = await this.keywordSearchQuery(query, opts);

    const hybridResults: HybridSearchResult[] = results.map((r, index) => ({
      itemId: r.itemId,
      itemKey: r.itemKey,
      libraryKey: r.libraryKey,
      title: '',
      creators: '',
      year: 0,
      semanticScore: null,
      keywordScore: r.score,
      rrfScore: r.score, // Use raw score for keyword-only
      semanticRank: null,
      keywordRank: index + 1,
      source: 'keyword' as const,
    }));

    // Keyword mode reads no passages, so a matched annotation is the only
    // excerpt there is (issue #65).
    results.forEach((r, index) => {
      if (r.annotation) showAnnotation(hybridResults[index], r.annotation.evidence);
    });

    const top = hybridResults.slice(0, opts.finalTopK);
    if (deferDetails) deferDetails(rows => this.populateItemMetadata(rows));
    else await this.populateItemMetadata(top);
    return top;
  }

  /**
   * Semantic search using embeddings
   */
  private async semanticSearchQuery(
    query: string,
    opts: SearchSettings,
    queryEmbedding?: Float32Array,
    vectors?: QueryVectorProvider,
    includeDetails = true,
  ): Promise<SemanticHit[]> {
    if (!this.semanticSearch.isReady()) await this.semanticSearch.init();
    const results = await this.semanticSearch.search(query, {
      topK: opts.semanticTopK,
      minSimilarity: opts.minSimilarity,
      libraryId: opts.libraryId,
      returnAllChunks: opts.returnAllChunks,
      candidateFilter: await eligibleCandidates(opts),
      queryEmbedding,
    }, vectors, includeDetails);

    return results
      .filter((r): r is SearchResult & { itemId: number } => r.itemId !== undefined && r.itemId > 0)
      .map(r => ({
        itemId: r.itemId,
        libraryKey: r.libraryKey,
        itemKey: r.itemKey,
        itemPk: r.itemPk,
        score: r.similarity,
        textSource: r.textSource,
        chunkIndex: r.chunkIndex ?? r.matchedChunkIndex,
        chunkText: r.chunkText,
        pageNumber: r.pageNumber,
        paragraphIndex: r.paragraphIndex,
        noteKey: r.noteKey,
        attachmentKey: r.attachmentKey,
      }));
  }

  /**
   * Keyword search using Zotero's built-in search
   *
   * Zotero's quicksearch doesn't rank by relevance, so we add our own scoring:
   * - Title contains query terms → higher score
   * - Year matches query year → bonus
   * - Author matches query pattern → bonus
   */
  private async keywordSearchQuery(
    query: string,
    opts: SearchSettings
  ): Promise<KeywordHit[]> {
    const itemIds = new Set<number>();
    const annotationCandidates: AnnotationCandidate[] = [];
    const resolution = { excludeBooks: excludeBooks(),
      limit: opts.keywordTopK === Infinity ? Infinity : MAX_KEYWORD_CANDIDATES };
    // Bound broad matches per library so a large personal library cannot
    // displace every group hit before they are scored together.
    const parents = new Map<number, StableIdentity>();
    for await (const { libraryId, ids } of keywordMatches(this.semanticSearch, query, opts)) {
      const facts = await describeKeywordMatches(ids, libraryId, parents);
      for (const id of resolveKeywordMatches(facts, resolution)) {
        if (id !== opts.excludeItemId) itemIds.add(id);
      }
      for (const fact of facts) {
        if (fact.annotation && fact.owner) {
          annotationCandidates.push({ ownerId: fact.owner.itemId, evidence: fact.annotation });
        }
      }
    }

    // Extract query components for scoring
    const queryLower = query.toLowerCase();
    // Same notion of a term as the chunk choice for a keyword hit uses.
    const queryTerms = keywordTerms(query);
    const queryYearMatch = query.match(/\b(19|20)\d{2}\b/);
    const queryYear = queryYearMatch ? queryYearMatch[0] : null;

    // Keep, for each paper, the matched annotation that best explains the hit,
    // so it can be shown instead of an unrelated passage (issue #65).
    const annotations = chooseAnnotationEvidence(annotationCandidates, queryTerms);

    // Score each result based on match quality
    const scoredResults: KeywordHit[] = [];

    for (const itemId of itemIds) {
      const identity = parents.get(itemId)!;
      const access = resolveItemAccess(identity);
      if (access.state !== 'ready' || access.itemId !== itemId) continue;
      try {
        const item = await Zotero.Items.getAsync(itemId);
        if (!item) continue;

        let score = 0.5; // Base score

        // Title matching
        const title = itemTitle(item).toLowerCase();
        let titleMatchCount = 0;
        for (const term of queryTerms) {
          if (title.includes(term)) {
            titleMatchCount++;
          }
        }
        // Bonus for title matches (up to 0.3)
        if (queryTerms.length > 0) {
          score += 0.3 * (titleMatchCount / queryTerms.length);
        }

        // Exact title match bonus
        if (queryTerms.length > 0 && queryTerms.every(term => title.includes(term))) {
          score += 0.15; // All query terms in title
        }

        // Year matching
        if (queryYear) {
          if (itemDate(item).includes(queryYear)) {
            score += 0.15; // Year match bonus
          }
        }

        // Author matching (check if query contains author-like patterns)
        // Only check names with 3+ chars to avoid false positives like "Li" in "literature"
        const creators = item.getCreators();
        if (creators && creators.length > 0) {
          for (const creator of creators) {
            const lastName = (creator.lastName || '').toLowerCase();
            if (lastName && lastName.length >= 3 && queryLower.includes(lastName)) {
              score += 0.1; // Author match bonus
              break;
            }
          }
        }

        // Cap score at 1.0 (100%)
        score = Math.min(score, 1.0);

        scoredResults.push({ ...identity, itemId, score, annotation: annotations.get(itemId) });
      } catch (e) {
        // If we can't get item metadata, use base score
        scoredResults.push({ ...identity, itemId, score: 0.5, annotation: annotations.get(itemId) });
      }
    }

    checkResultAccess(scoredResults);
    // Sort by score descending
    scoredResults.sort((a, b) => b.score - a.score);

    // Return top K with normalized scores
    return scoredResults.slice(0, opts.keywordTopK);
  }

  /**
   * Reciprocal Rank Fusion
   *
   * Combines results from multiple ranked lists using the formula:
   * RRF(d) = Σ weight_i / (k + rank_i(d))
   *
   * Properties:
   * - Doesn't need score normalization (works on ranks only)
   * - Increasing k reduces the relative advantage of higher ranks.
   *   In one list, rank 1 contributes (k + 10) / (k + 1) times as much
   *   as rank 10: 5.5 at k = 1 and about 1.15 at k = 60.
   * - Typical k = 60 (from original RRF paper by Cormack et al.)
   *
   * @param semanticResults - Results from semantic search, ordered by similarity
   * @param keywordResults - Results from keyword search, ordered by relevance
   * @param opts - Options including rrfK and semanticWeight
   */
  private reciprocalRankFusion(
    semanticResults: SemanticHit[],
    keywordResults: KeywordHit[],
    opts: typeof DEFAULT_OPTIONS
  ): HybridSearchResult[] {
    const k = opts.rrfK;
    const semanticWeight = opts.semanticWeight;
    const keywordWeight = 1 - semanticWeight;

    // When returnAllChunks is true, use itemId-chunkIndex as key to preserve all chunks
    // Otherwise, use just itemId (MaxSim-style aggregation)
    const useChunkKey = opts.returnAllChunks;

    // Build maps for quick lookup
    // Key is either "itemId" or "itemId-chunkIndex" depending on mode
    const semanticMap = new Map<string, SemanticHit & { rank: number }>();
    semanticResults.forEach((r, index) => {
      const key = useChunkKey ? `${r.itemId}-${r.chunkIndex ?? 0}` : String(r.itemId);
      // In all-chunks mode, keep all entries; in MaxSim mode, keep only first (best) per item
      if (!semanticMap.has(key)) {
        semanticMap.set(key, { ...r, rank: index + 1 });
      }
    });

    const keywordMap = new Map<string, KeywordHit & { rank: number }>();
    keywordResults.forEach((r, index) => {
      const key = String(r.itemId);
      if (!keywordMap.has(key)) {
        keywordMap.set(key, { ...r, rank: index + 1 });
      }
    });

    // Every semantic passage already receives the item's keyword rank.
    // Back-fill a synthetic item row only for an otherwise absent paper.
    const represented = new Set(semanticResults.map(r => r.itemId));
    const allKeys = new Set(semanticMap.keys());
    for (const { itemId } of keywordResults) {
      if (!represented.has(itemId)) allKeys.add(String(itemId));
    }

    // Calculate RRF score for each unique entry
    const fusedResults: HybridSearchResult[] = [];

    for (const key of allKeys) {
      const semantic = semanticMap.get(key);
      // For keyword, always use itemId (keyword search doesn't have chunks)
      const itemId = semantic?.itemId ?? parseInt(key.split('-')[0]);
      const keyword = keywordMap.get(String(itemId));

      // RRF formula with weights:
      // RRF(d) = semanticWeight / (k + semantic_rank) + keywordWeight / (k + keyword_rank)
      let rrfScore = 0;
      if (semantic) {
        rrfScore += semanticWeight * (1 / (k + semantic.rank));
      }
      if (keyword) {
        rrfScore += keywordWeight * (1 / (k + keyword.rank));
      }

      if (rrfScore === 0) continue;

      // Determine source
      let source: 'both' | 'semantic' | 'keyword';
      if (semantic && keyword) {
        source = 'both';
      } else if (semantic) {
        source = 'semantic';
      } else {
        source = 'keyword';
      }

      fusedResults.push({
        itemId,
        itemKey: (semantic ?? keyword!).itemKey,
        libraryKey: (semantic ?? keyword!).libraryKey,
        title: '',
        creators: '',
        year: 0,
        semanticScore: semantic?.score ?? null,
        keywordScore: keyword?.score ?? null,
        rrfScore,
        semanticRank: semantic?.rank ?? null,
        keywordRank: keyword?.rank ?? null,
        source,
        textSource: semantic?.textSource,
        chunkIndex: semantic?.chunkIndex,
        chunkText: semantic?.chunkText,
        pageNumber: semantic?.pageNumber,
        paragraphIndex: semantic?.paragraphIndex,
        noteKey: semantic?.noteKey,
        attachmentKey: semantic?.attachmentKey,
      });
    }

    // Sort by RRF score descending (highest score first)
    fusedResults.sort((a, b) => b.rrfScore - a.rrfScore);

    return fusedResults;
  }

  /**
   * Populate item metadata (title, creators, year) for results
   */
  private async populateItemMetadata(results: HybridSearchResult[]): Promise<void> {
    for (const result of results) {
      try {
        const item = await Zotero.Items.getAsync(result.itemId);
        if (item) {
          if (item.key !== result.itemKey) throw new IndexChangedError();
          result.title = itemTitle(item) || 'Untitled';

          // Get year from date field
          const dateStr = itemDate(item);
          if (dateStr) {
            const yearMatch = dateStr.match(/\d{4}/);
            if (yearMatch) {
              result.year = parseInt(yearMatch[0]);
            }
          }

          // Format creators
          const creators = item.getCreators();
          if (creators && creators.length > 0) {
            const firstAuthor = creators[0].lastName || creators[0].name || '';
            if (creators.length === 1) {
              result.creators = firstAuthor;
            } else if (creators.length === 2) {
              const secondAuthor = creators[1].lastName || creators[1].name || '';
              result.creators = `${firstAuthor} & ${secondAuthor}`;
            } else {
              result.creators = `${firstAuthor} et al.`;
            }
          }
        }
      } catch (error) {
        if (error instanceof IndexChangedError) throw error;
        this.logger.warn(`Failed to get metadata for item ${result.itemId}:`, error);
      }
    }
  }

  /**
   * Analyze query to determine optimal search strategy
   *
   * Returns recommended weights based on query characteristics:
   * - Author patterns → boost keyword
   * - Year patterns → boost keyword
   * - Acronyms → boost keyword
   * - Exact phrases (quotes) → boost keyword
   * - Questions → boost semantic
   * - Long conceptual queries → boost semantic
   */
  analyzeQuery(query: string): QueryAnalysis {
    const tokens = query.toLowerCase().split(/\s+/);
    const detectedPatterns: string[] = [];

    // Patterns that suggest keyword search is important
    const hasYear = /\b(19|20)\d{2}\b/.test(query);
    const hasAuthorPattern = /\b[A-Z][a-z]+\s+(et\s+al\.?|&|\band\b)/i.test(query);
    const hasAcronym = /\b[A-Z]{2,}\b/.test(query);
    const hasQuotes = query.includes('"') || query.includes("'");
    const hasSpecialChars = /[<>=]/.test(query);
    const hasShortTerms = tokens.some(t => t.length <= 3 && t.length > 0);

    // Patterns that suggest semantic search is important
    const isQuestion = /^(what|how|why|when|where|which|who)\b/i.test(query);
    const isConceptual = tokens.length >= 4 && !hasYear && !hasAuthorPattern;
    const hasConceptualPhrases = /\b(related to|similar to|about|regarding|concerning)\b/i.test(query);

    let keywordBoost = 0;

    if (hasYear) {
      keywordBoost += 0.15;
      detectedPatterns.push('year');
    }
    if (hasAuthorPattern) {
      keywordBoost += 0.2;
      detectedPatterns.push('author pattern');
    }
    if (hasAcronym) {
      keywordBoost += 0.1;
      detectedPatterns.push('acronym');
    }
    if (hasQuotes) {
      keywordBoost += 0.15;
      detectedPatterns.push('exact phrase');
    }
    if (hasSpecialChars) {
      keywordBoost += 0.1;
      detectedPatterns.push('special characters');
    }
    if (hasShortTerms && tokens.length <= 2) {
      keywordBoost += 0.1;
      detectedPatterns.push('short terms');
    }

    let semanticBoost = 0;
    if (isQuestion) {
      semanticBoost += 0.15;
      detectedPatterns.push('question');
    }
    if (isConceptual) {
      semanticBoost += 0.1;
      detectedPatterns.push('conceptual');
    }
    if (hasConceptualPhrases) {
      semanticBoost += 0.1;
      detectedPatterns.push('conceptual phrases');
    }

    // Base weight is 0.5 (equal), adjust based on detected patterns
    // Clamp to [0.2, 0.8] to always give both methods some weight
    const semanticWeight = Math.max(0.2, Math.min(0.8, 0.5 + semanticBoost - keywordBoost));

    let reasoning: string;
    if (detectedPatterns.length > 0) {
      reasoning = detectedPatterns.join(', ');
    } else {
      reasoning = 'balanced query';
    }

    return {
      semanticWeight,
      reasoning,
      detectedPatterns,
    };
  }

  /**
   * Smart search that auto-adjusts weights based on query analysis
   */
  async smartSearch(
    query: string, options: HybridSearchOptions = {}, vectors?: QueryVectorProvider, deferDetails?: DeferSearchDetails,
  ): Promise<HybridSearchResult[]> {
    const analysis = this.analyzeQuery(query);
    this.logger.info(`Query analysis: weight=${analysis.semanticWeight.toFixed(2)}, ${analysis.reasoning}`);

    return this.search(query, {
      ...options,
      semanticWeight: options.semanticWeight ?? analysis.semanticWeight,
    }, vectors, deferDetails);
  }

}

// Export types for use in UI
export type SearchMode = 'hybrid' | 'semantic' | 'keyword';

