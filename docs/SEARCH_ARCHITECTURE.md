# Search Architecture

A comprehensive guide to how semantic and hybrid search works in ZotSeek.

---

## Table of Contents

1. [Overview](#overview)
   - [Shared search and indexing](#shared-search-and-indexing)
2. [Search Modes](#search-modes)
3. [Hybrid Search with RRF](#hybrid-search-with-rrf)
   - [The Similarity Threshold](#the-similarity-threshold)
   - [Which Chunk Represents a Keyword Hit](#which-chunk-represents-a-keyword-hit)
4. [Multi-Query Search](#multi-query-search)
   - [AND/OR Combination](#andor-combination)
   - [AND Combination Formulas](#and-combination-formulas)
5. [Semantic Search Pipeline](#semantic-search-pipeline)
   - [MaxSim Aggregation](#maxsim-aggregation)
   - [Parent-Child Retrieval Pattern](#parent-child-retrieval-pattern)
6. [Chunking Strategy](#chunking-strategy)
   - [Trade-offs: Chunk Size Selection](#trade-offs-chunk-size-selection)
   - [Default maxTokens](#default-maxtokens)
   - [Paragraph-Based Chunking](#paragraph-based-chunking)
   - [Truncation Detection (Max Chunks per Paper)](#truncation-detection-max-chunks-per-paper)
   - [Token Estimation](#token-estimation)
   - [Chunk Overlap](#chunk-overlap)
   - [Note Text Chunking](#note-text-chunking)
   - [Note Backfill for Already-Indexed Items](#note-backfill-for-already-indexed-items)
   - [Partial Writes: Failed Chunks Never Count as Indexed](#partial-writes-failed-chunks-never-count-as-indexed)
   - [Index Repair (Verify and Repair Index)](#index-repair-verify-and-repair-index)
7. [Section-Aware Chunking](#section-aware-chunking)
   - [References Filtering](#references-filtering)
8. [Performance Optimizations](#performance-optimizations)
   - [Embedding Reuse on Re-Index](#embedding-reuse-on-re-index)
9. [Embedding Model Registry](#embedding-model-registry)
    - [Curated Model Set](#curated-model-set)
    - [Partitioned Search by Model](#partitioned-search-by-model)
    - [Switching Models](#switching-models)
    - [Server-Backed Embeddings](#server-backed-embeddings)
10. [Database Schema](#database-schema)
    - [Stable Identity](#stable-identity)
    - [Per-Model Embeddings](#per-model-embeddings)
    - [Note Identity](#note-identity)
    - [PDF Sources](#pdf-sources)
11. [Query Analysis](#query-analysis)
    - [Resolving Keyword Matches to Papers](#resolving-keyword-matches-to-papers)
    - [Keyword Scoring](#keyword-scoring)

---

## Overview

### Shared search and indexing

The main plugin owns one search service and one indexing engine. The two
dialog scripts run in separate JavaScript contexts. They call
`Zotero.ZotSeek.api` and import only types from the engines. Importing a
runtime engine value in a dialog can create another worker and a private copy
of the vector cache.

| Caller | Entry point in the main plugin | Responsibility |
| --- | --- | --- |
| Search window and reader text selection | `searchService.searchQueries` | Select semantic, keyword or hybrid mode, apply weights, combine queries, exclude the source and group passages |
| Similar Documents window | `searchService.findSimilar` | Resolve a local ID and score the indexed source against other items |
| REST and MCP | `http-tools.ts` → `searchQueries` or `findSimilarByIdentity` | Validate input, resolve scope, map scores and links to the existing wire format |
| JavaScript | `api.search` | Embed text or reuse `queryEmbedding`. Apply `candidateFilter` to eligible passages before scoring and ranking papers or passages. |
| JavaScript | `api.findSimilar`, `api.findSimilarByIdentity` | Compare stored vectors, excluding the source and `excludeItemIds`. Always rank papers. Neither method invokes `candidateFilter`. |
| JavaScript | `api.searchQueries` | Use the dialog’s modes, preferences and multi-query combinations. |
| Selection, collection, library, reader prompt, JavaScript and resume | `indexingEngine` with `bulk` or `backfill` | Select eligible items and report progress, pause and cancellation |
| Notifications, missing model coverage and repair | `indexingEngine` with `auto`, `model` or `repair` | Use the same checkpoints and write rules with operation-specific selection and extraction |

`src/core/search-service.ts` uses one `HybridSearchEngine` backed by the same
semantic `SearchEngine` that scores similar documents. Keyword-only queries
can start without loading a model. A dialog coalesces identical requests in
flight. Repeating a completed request rechecks access even when the query,
settings, model and index generation are unchanged.
HTTP callers retain their own result limit and response schema.

Passage numbers are local to one item and embedding model. Scoring and excerpt
lookups use the same model. A change during a semantic or hybrid request
requires a retry. Similar-document results deliberately omit excerpts.
Coverage counts only committed per-model entries, even during a partial pass.

The dialog invalidates the previous request as soon as the active inputs change.
It waits 500 ms after typing. Explicit searches and reader selections skip the
delay. While the service is busy, the dialog keeps only the newest replacement.
It checks the request again after the search and after table rendering before
updating history, status or collection actions.

Use the pair `(libraryKey, itemKey)` across profiles. `itemPk` belongs to one
index. Numeric Zotero IDs belong to one profile. See the [JavaScript API](API.md)
for option defaults and the fields returned by each method.

`src/core/search-scope.ts` resolves a collection to its library before either
branch runs. An incompatible library filter yields no results. Unscoped native
keyword searches cover the personal library and accessible groups with any
model coverage. The store checks group keys using indexed lookups without
reading vectors. Single queries and OR take up to 5,000 distinct keyword
parents per library before ranking them together. AND considers every
eligible parent in scope. A failure to run a search propagates to the
caller. A successful search with no matches returns an empty list.

Book exclusion uses live Zotero item IDs before SIMD or JavaScript ranks
candidates, including similar documents. The keyword branch checks the
owning item's type. Each branch can supply at least the requested result
limit. In passage view, fusion assigns keyword evidence to the semantic
passages of the same item. Only items absent from the semantic branch need
a separate keyword row and an excerpt lookup.

The [engine](../src/core/indexing-engine.ts) admits one writer at a time.
The [active pipeline](../src/core/indexing-v34.ts) freezes model, mode,
child-note setting and limits. It reads each selected source and checks the
[versioned fingerprint](database/v34.md#fingerprint-v1) for the exact request.
A batch of up to ten parents shares one transaction. Only a committed batch
advances progress. The writer also rechecks access inside the transaction.

The [resume handler](../src/core/indexing-resume.ts) can save a v34 scope for
a library, collection or notes backfill job starting with at least 25 items.
It asks for confirmation before rechecking the current items from the beginning.
A resumed rebuild never clears the index again. [Repair](#index-repair-verify-and-repair-index)
has a separate marker even for one item. [API callers](API.md#retry-an-interrupted-call)
retry their own requests.

When Zotero grants a quit, Core stops the writer before progress windows
unload. Explicit cancellation clears the matching marker. During a restart,
the new bootstrap waits for the old store to finish closing, even if the
disable callback timed out.

`src/core/index-cleanup-observer.ts` captures the identity of a deleted or
trashed item before the host can forget it. The engine drains deferred
deletions before replaying automatic changes, including when a writer fails.
For a trash notification, Core reloads the item through the Zotero API
inside the cleanup transaction and deletes passages only if the item is
still in the trash. Permanent deletions use the captured identity directly.
Leaving a group invalidates local IDs and preserves its embeddings.
The [observer](../src/core/auto-index-manager.ts) marks affected requests
for update even when automatic indexing is disabled. It can recover a
deleted child's parent from stored source keys.

Search and indexing share an embedding pipeline. Maintenance operations
such as switching models and compacting the database wait for active queries.
The store serializes SQLite operations on its dedicated connection.

A rebuild requires two confirmations. The second names the scope to
repopulate. The writer selects eligible items and prepares the active
model before clearing the index. The clear removes all libraries, all models
and the last duration in one transaction. Schema and ownership markers survive. Subsequent batches cover only the confirmed scope and active
model. Cancelling after the clear can leave a partial index.

## Search Modes

### 🔗 Hybrid (Recommended)

Hybrid search combines two lists. A paper about *trust in AI* might match
the topic through a passage about confidence in automated decisions. A
query for *Smith 2023* might find the paper through its author and date.
[Query analysis](#query-analysis) adjusts the relative weights of the lists
unless the caller supplies a weight.

### 🧠 Semantic Only

Uses AI embeddings to find conceptually related papers, even with different wording.

**Best for:**
- Conceptual queries: "how does automation affect human decision making"
- Finding related work with different terminology
- Exploratory research

**Limitations:**
- Doesn't understand author names or years
- May miss exact technical terms

### 🔤 Keyword Only

Uses Zotero's built-in quick search, which covers titles, authors, years and
tags as well as the text of attached PDFs and of child notes. A match inside a
PDF or a note is credited to the paper the file or the note belongs to (see
[Resolving keyword matches to papers](#resolving-keyword-matches-to-papers)).

**Best for:**
- Author searches: "Smith 2023"
- Exact terms: "PRISMA 2020"
- Tag-based filtering
- Exact phrases you remember from a PDF or wrote in a note

**Limitations:**
- No semantic understanding
- Won't find synonyms or related concepts
- Full-text matching depends on Zotero having indexed the attachment

---

## Hybrid Search with RRF

### What is Reciprocal Rank Fusion?

ZotSeek combines the two ranked lists using one-based ranks. Let `w` be the
semantic weight. The keyword weight is `1 − w`. A missing rank contributes
zero. The default `k` is 60.

```text
score = w / (k + semanticRank) + (1 − w) / (k + keywordRank)
```

With equal weights, the [REST example](REST.md#search-the-library) gives
these ranks for *wetlands*.

| Paper | Semantic rank | Keyword rank | Weighted score | Returned `score` |
| --- | ---: | ---: | --- | ---: |
| River ecology | 1 | 2 | 0.5/61 + 0.5/62 ≈ 0.01626 | 0.016 |
| Wetlands | — | 1 | 0.5/61 ≈ 0.00820 | 0.008 |

Two first places give the maximum `1/61 ≈ 0.01639`. A score of 0.03 would
exceed that bound. Increasing `k` reduces the relative lead of higher ranks.
The raw cosine and keyword relevance determine the two ranks. Clients can
read them separately as [component scores](MCP.md#ranking-and-similarity).

### Result Indicators

| Icon | Meaning | Interpretation |
|------|---------|----------------|
| 🔗 | Found by both | The paper appears in both ranked lists. |
| 🧠 | Semantic only | Conceptually related but may use different terminology |
| 🔤 | Keyword only | Retrieved by Zotero search. An indexed passage can still supply an excerpt and a score. |

### The Similarity Threshold

**Min similarity** sets a cosine cutoff for semantic retrieval. The service
uses the selected threshold even when it [adjusts weights](#query-analysis)
automatically. For a single query, the effect depends on the search mode.

| Mode | Ranking and threshold |
| --- | --- |
| Semantic | Return passages at or above the cutoff, or each paper’s best eligible passage. Rank by cosine. |
| Keyword | Rank by [keyword relevance](#keyword-scoring) from 0.5 to 1. Skip vector scoring. |
| Hybrid | Apply the cutoff to the semantic list before fusion. Keep keyword matches eligible regardless of cosine. Rank by weighted RRF. |

A paper that matches only by keyword can still have indexed passages.
After ranking, `scoreItems` can supply an excerpt and a cosine below the
cutoff. In the example above, *Wetlands* has `semanticScore: 0.238` at a
cutoff of 0.3. It keeps `source: "keyword"` and the same rank. Without
usable vectors the cosine stays `null`. The dialog shows the available
cosine or, if absent, the keyword score. REST and MCP return the fused
value in `score` for hybrid searches.

### Which Chunk Represents a Keyword Hit

For a hybrid result found only by keyword, `scoreItems` selects the passage
covering the most distinct query terms. Cosine breaks ties. In this example,
the note contains both terms in `RCIS 2025` and wins despite a lower cosine.

```
    keyword-only hit, item's chunks:

    chunk 12  Methods    terms: 0   cosine 0.456   ──┐
    chunk 31  Findings   terms: 0   cosine 0.441     │  ranked below
    chunk 44  Note       terms: 2   cosine 0.437   ──┴─▶ CHOSEN
```

- **Terms** are the same tokens the keyword relevance scorer uses (`keywordTerms()`: lowercased, split on whitespace, single characters dropped, each counted once), so a chunk repeating one word cannot outrank one carrying the whole phrase.
- **When no chunk contains any term** — a hit matched on a tag or a creator, say — every candidate sits at zero and the ranking collapses to plain MaxSim, which is the pre-1.22.0 behaviour. There is no separate fallback path.
- **Semantic hits are untouched.** Where the semantic leg found the item, its closest chunk *is* the reason it matched, so no term map is supplied and nothing changes.

`VectorStoreSQLite.getChunkTextsContaining()` checks only the requested items and model. It escapes `%` and `_` in bound search terms so SQLite treats them literally. The read returns up to 600 matching passages. Any remaining candidates rely on similarity alone.

---

## Multi-Query Search

The search dialog combines up to four inputs. Each contributes at most one
score per paper, even in passage view. One input can still return several
passages from the same paper.

### AND/OR Combination

- **AND** considers every eligible parent per input. It applies the final
  result limit only after intersecting and ranking the papers.
- **OR** keeps up to `max(100, finalTopK)` papers per input. A match in any
  retained list qualifies. The highest component score wins.

The [search service](../src/core/search-service.ts) uses cosine for a
semantic or dual match. For a keyword-only match it uses keyword relevance,
falling back to the fusion score if that component is absent. A cosine
computed for a keyword excerpt cannot affect eligibility or ranking.

```text
perInputLimit = infinity for AND, max(100, finalTopK) for OR
for each input:
    retrieve papers with the selected semantic cutoff and perInputLimit
    for each hit:
        if source is keyword:
            value = keywordScore if present, otherwise rrfScore
        else:
            skip if semanticScore < minSimilarity
            value = semanticScore
        keep the highest eligible value for this paper and input

for each paper with at least one match:
    skip if AND and any input is missing
    combinedScore = selected AND formula or maximum for OR
sort by combinedScore descending and return the first finalTopK papers
```

Consider three cases with `finalTopK = 20` and `minSimilarity = 0.70`.

1. Paper A ranks 101st for the first input and first for the second.
   If A is the only common paper, AND returns it. OR keeps only the
   first 100 papers per input, so A competes on its second score alone.
2. Two passages from A score 0.84 and 0.76 for the first input. A contributes
   0.84 regardless of passage order.
3. Suppose the second input finds A by keyword alone at 0.50. AND with
   **Minimum** keeps A at 0.50. The cutoff applies to each semantic match
   before combination. There is no cutoff on the combined score.

`queryScores` lists each contribution in input order. OR displays zero for
a missing input. The service tracks membership separately so a genuine zero
can still count as a match.

### AND Combination Formulas

With the default cutoff of 0.30, three semantic scores of 0.85, 0.72 and
0.68 all qualify. The dialog rounds each percentage to a whole number.

| Setting | Calculation | `combinedScore` (up to three decimals) | Match column |
| --- | --- | ---: | --- |
| Minimum (default) | min(0.85, 0.72, 0.68) | 0.68 | `68% (85\|72\|68)` |
| Product | (0.85 × 0.72 × 0.68)^(1/3) | 0.747 | `75% (85\|72\|68)` |
| Average | (0.85 + 0.72 + 0.68) / 3 | 0.75 | `75% (85\|72\|68)` |

The [JavaScript API](API.md#searchqueriesqueries-options) accepts `min`,
`product` (geometric mean) and `average` (arithmetic mean).

```js
const { results } = await Zotero.ZotSeek.api.searchQueries(
  ["soil erosion", "river banks"],
  { mode: "hybrid", operator: "and", andFormula: "min", finalTopK: 20 }
);
```

---

## Semantic Search Pipeline

### Embedding Generation

```
┌─────────────────────────────────────────────────────────────────────┐
│                     EMBEDDING PIPELINE                              │
├─────────────────────────────────────────────────────────────────────┤
│                                                                     │
│  INPUT TEXT                           EMBEDDING VECTOR              │
│  ┌─────────────────────────┐         ┌─────────────────────┐        │
│  │ "Machine learning for   │         │ [0.023, -0.045,     │        │
│  │  medical diagnosis      │   →     │  0.012, 0.089,      │        │
│  │  using deep neural      │         │  -0.034, 0.056,     │        │
│  │  networks..."           │         │  ... 768 values]    │        │
│  └─────────────────────────┘         └─────────────────────┘        │
│                                                                     │
│  BUNDLED MODEL                                                      │
│  ├── Xenova/nomic-embed-text-v1.5 (quantized ONNX)                  │
│  ├── Dimensions: 768                                                │
│  ├── Documents: "search_document: <text>"                           │
│  └── Queries:   "search_query: <text>"                              │
│                                                                     │
└─────────────────────────────────────────────────────────────────────┘
```

### Cosine Similarity

```
                         COSINE SIMILARITY
                         ═════════════════

                              A · B
    similarity(A, B) = ─────────────────
                        ||A|| × ||B||

    Where:
    • A · B = dot product = Σ(a[i] × b[i])
    • ||A|| = magnitude = √(Σ a[i]²)

    ┌─────────────────────────────────────────────────────────────┐
    │ INTERPRETATION:                                             │
    ├─────────────────────────────────────────────────────────────┤
    │                                                             │
    │  1.0 ████████████████████████████████████ Identical        │
    │  0.9 ███████████████████████████████████  Very similar     │
    │  0.7 █████████████████████████████        Related topics   │
    │  0.5 ███████████████████                  Loosely related  │
    │  0.3 ███████████                          Different topics │
    │  0.0                                       Completely different│
    │                                                             │
    └─────────────────────────────────────────────────────────────┘
```

### MaxSim Aggregation

When a paper has multiple chunks, we use **MaxSim** (Maximum Similarity):

```
    Paper A has 4 chunks: [summary, methods, findings, content]

    Query: "statistical analysis techniques"

    Similarities:
    ├── summary:  0.45  (abstract mentions statistics)
    ├── methods:  0.89  ← HIGHEST (detailed methods section)
    ├── findings: 0.52  (results discuss significance)
    └── content:  0.32  (background section)

    MaxSim Result: 0.89 (methods chunk matched best)
    Source Display: "Methods" ← Shows WHERE the match was found
```

This ensures that if *any* part of a paper matches your query, the paper ranks highly.

### Snippet Enrichment (Matched-Passage Preview)

The scoring loop deliberately works on vectors only: the in-memory embedding cache (`getAllCached()`) holds vectors plus light metadata (item identity, chunk index, page/paragraph, section), **not** chunk text. Keeping `chunk_text` out of the cache avoids hundreds of MB of RAM on large libraries.

Text search fetches excerpts after ranking. Similar-document searches report the winning passage index and skip this text lookup.

```
    1. Score eligible passages → optional MaxSim per item → sort by similarity
    2. slice(0, topK)                ← typically 20-50 rows
    3. populateChunkText(topResults) ← batch-fetch chunk_text for the
                                        matchedChunkIndex of each visible row
                                        (VectorStoreSQLite.getChunkTexts)
    4. result.chunkText is now set → UI shows it on hover
```

`getChunkTexts()` deduplicates the requested pairs and joins a bound
`VALUES` list to the primary key of `chunks`. Each statement reads up to
400 exact pairs for one model. Missing or empty text leaves the snippet
unset. `getChunkTextsContaining()` reads matching keys and text together
in one statement with the existing term limit and literal escaping.

The UI (`SearchResultsTable`) renders `chunkText` as a floating tooltip on row hover, windowed around the first matched query term and with those terms highlighted (keyword/hybrid modes only).

### Parent-Child Retrieval Pattern

ZotSeek implements a **parent-child retrieval pattern** that supports two granularity modes:

```
┌─────────────────────────────────────────────────────────────────────┐
│                   PARENT-CHILD RETRIEVAL                             │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  INDEXING: Paragraph-level (child chunks)                           │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │ Paper A                                                      │   │
│  │ ├── Chunk 0: Abstract (metadata only)                       │   │
│  │ ├── Chunk 1: Intro paragraph 1 (page 2, para 0)             │   │
│  │ ├── Chunk 2: Intro paragraph 2 (page 2, para 1)             │   │
│  │ ├── Chunk 3: Methods paragraph 1 (page 3, para 0)           │   │
│  │ └── ...                                                      │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                              │                                       │
│              ┌───────────────┴───────────────┐                      │
│              ▼                               ▼                       │
│  ┌─────────────────────┐         ┌─────────────────────┐           │
│  │  BY SECTION MODE    │         │  BY LOCATION MODE   │           │
│  │  (returnAllChunks   │         │  (returnAllChunks   │           │
│  │   = false)          │         │   = true)           │           │
│  ├─────────────────────┤         ├─────────────────────┤           │
│  │                     │         │                     │           │
│  │ MaxSim aggregation  │         │ Return ALL chunks   │           │
│  │ 1 result per paper  │         │ with individual     │           │
│  │ Best chunk score    │         │ scores & locations  │           │
│  │                     │         │                     │           │
│  │ Result:             │         │ Results:            │           │
│  │ Paper A: 89%        │         │ Paper A, p3 ¶0: 89% │           │
│  │ (Methods section)   │         │ Paper A, p2 ¶1: 52% │           │
│  │                     │         │ Paper A, p1 ¶0: 45% │           │
│  └─────────────────────┘         └─────────────────────┘           │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

#### By Section Mode (Default)

- **Aggregation**: MaxSim - returns highest similarity across all chunks
- **Results**: 1 result per paper
- The Location column uses the best passage’s location. A dash means no page is available.
- **Use case**: Overview of matching papers

#### By Location Mode

- A single query ranks matching passages individually up to the result limit. Several can belong to one paper.
- Multiple queries combine matches by paper.
- Each row uses its own page and paragraph when available. The ≈ symbol marks an estimate or an older page without a PDF key.
- **Use case**: Finding specific passages, evidence linking

#### Technical Implementation

```typescript
// Search options
interface SearchOptions {
  returnAllChunks?: boolean;  // true = By Location, false = By Section
}

// RRF fusion key changes based on mode
const key = returnAllChunks
  ? `${itemId}-${chunkIndex}`  // Unique per chunk
  : String(itemId);            // Unique per paper
```

---

## Chunking Strategy

### Trade-offs: Chunk Size Selection

Smaller chunks can isolate a detail but may exhaust the passage budget earlier in a long paper. Larger chunks keep more context around a match. The effect on retrieval depends on the text, model and query. See the [historical comparison of two settings](#chunk-size-trade-offs-empirical-analysis).

### Default maxTokens

The [defaults](../src/core/index-settings.ts) are `maxTokens = 2000` and `maxChunksPerPaper = 100`. The first sets an estimated token budget per passage. The second limits the number of passages. Notes have a [separate budget](#note-text-chunking).

### Paragraph-Based Chunking

The [chunker](../src/utils/chunker.ts) reserves space for the title and splits oversized paragraphs at sentence boundaries. A single sentence can exceed the token estimate. A separate [limit of 8,000 UTF-16 code units](../src/utils/embedding-limits.ts) applies to each passage, including its title, before the model prefix. The chunker splits longer text again, even within a sentence if necessary. Raising `maxTokens` cannot override this limit.

### Truncation Detection (Max Chunks per Paper)

Long papers can exceed `maxChunksPerPaper` (default 100). When that happens the chunker stops adding chunks at the ceiling — silently, in versions before this. The chunker now reports a `wasTruncated` flag alongside `pagesIndexed`/`pagesTotal`:

```
chunkDocumentWithPagesEx(...) → {
  chunks:        [...],
  wasTruncated:  true,
  pagesIndexed:  18,
  pagesTotal:    52,
}
```

The [status column](USER_GUIDE.md#indexing-status-column) uses `item_models.was_truncated` for the active model, mode and note setting. The page totals are temporary. An unresolved incident takes precedence over a passage limit. See the [v34 display rules](indexing/status.md#zotero-status-column).

To include more passages, raise **Max chunks per paper** and run **Verify and Repair Index**. Abstract mode reads title and abstract, plus child notes if enabled. A matching exclusion tag skips the whole item during indexing and leaves previously stored passages intact.

### Token Estimation

`estimateTokens()` counts each matched CJK character or full-width punctuation mark as one token. It multiplies the remaining whitespace-separated word count by 1.3 and rounds up. For example, 1,000 English words yield an estimate of 1,300 tokens. The model’s tokenizer may count differently, and the number of characters depends on the text.

### Chunk Overlap

ZotSeek does not deliberately repeat body text across consecutive chunks. It can repeat the title to provide context.

For comparison, the [Python LangChain `TextSplitter` at revision `fa7da1c`](https://github.com/langchain-ai/langchain/blob/fa7da1c8db821b751c5a32814e9e89b2cba6ec54/libs/text-splitters/langchain_text_splitters/base.py#L65-L68) sets `chunk_overlap=200` and `length_function=len` by default. On Python strings this measures 200 Unicode code points. Both settings are configurable. Measuring overlap in tokens requires a token-counting function.

### Note Text Chunking

Child notes are a separate text source (`note`, issue #50), gated by `zotseek.indexNotes` (default `false`) and applied in both indexing modes. When enabled, [`readSources()`](../src/core/sources-v34.ts) reads every child note via `item.getNotes()`, converts each note's HTML body to plain text with `noteHtmlToText()` (`src/utils/note-text.ts`), and chunks **each note separately**:

```
item.getNotes() → [noteId, ...]
        │
        ▼
noteHtmlToText(note.getNote())     block tags (<p>, <li>, <div>, ...) → "\n\n"
        │                          <img> stripped; entities unescaped after tags
        ▼
chunkNotesEx(title, [{key, text}, ...], options)
        │      └─ Split each note separately (same paragraph-based splitter
        │         as the main content), then indices re-based across the
        │         combined set and maxChunksPerPaper applied to that set
        ▼
Chunk[] with type 'note', required noteKey ─► appended to the item's other chunks
                                            BEFORE the content hash is computed
```

Keeping notes separate prevents short notes from sharing one vector. It also lets the indexer reuse unchanged passages when a different note is edited.

Note keys and passage text contribute to the full fingerprint.

The notes share a separate per-item budget. `chunkNotesEx()` splits each passage at the worker's 8,000 UTF-16 unit limit before applying the budget. The worker rejects oversized document input. Query shortening remains independent. A note suffix omitted by the budget sets the partial-coverage flag.

Note chunks carry **no location data**. `pageNumber`, `paragraphIndex`, `startChar` and `endChar` are cleared by `chunkNoteText()`: the shared splitter estimates a page number from character offset, which is meaningful for PDF text and fiction for a note (it would climb one "page" per ~3000 characters of note text). Those fields are persisted and consumed — the Location column in the results table, opening a hit at a page in the PDF reader, and the MCP payload — so a note hit shows an empty Location and never opens the PDF at a page.

A note chunk can carry the child note’s stable eight-character `noteKey`. Activating the row selects that note only while it belongs to the indexed paper in the same library. If the key is absent or stale, ZotSeek selects the paper.

`noteHtmlToText()` strips `<script>`/`<style>` blocks and `<img>` tags entirely — every embedding model ZotSeek ships is text-only, so an image contributes nothing, but the text around it is preserved. Entities (`&amp;`, `&lt;`, ...) are unescaped only after tags are stripped, so an escaped `&lt;p&gt;` in a note's body is never mistaken for real markup.

### Note Backfill for Already-Indexed Items

Enabling child notes changes the request. The backfill command selects
already indexed parents with child notes. Like Update it rechecks the full
request and can reuse unchanged vectors. Disabling notes immediately filters
semantic results. A [reduction](indexing/operations.md#reducing-scope)
requires confirmation before deleting passages.

### Partial Writes: Failed Chunks Never Count as Indexed

An incomplete first attempt can contribute verified passages. The writer
records a retry without a success date or fingerprint. If this request
already succeeded, an incomplete refresh retains the verified title,
passages, links and vectors together. Confirmed deletions still take effect.
[Tests](../test/indexing-v34.test.ts) compare the actual content across
a failed refresh and a restart.

### Index Repair (Verify and Repair Index)

[Repair](../src/core/index-repair.ts) lists accessible items with a configuration or
passages for the active model. The selection command restricts this list to stable
library and item keys. Both commands recheck the full confirmed request even
when the fingerprint matches. The writer compares stored text, locations and
vectors inside the transaction. An unchanged valid result keeps its original
date. An invalid vector is excluded from reuse and search until replaced.

The [report](../src/core/repair-diagnostics.ts) uses evidence from committed
checkpoints. Only the request and optional selection go into
`zotseek.v34.repair.pendingScope`. The [resume handler](../src/core/indexing-resume.ts)
rechecks permissions and asks for confirmation. See the [repair replay](indexing/repair.md)
for recovery, limits and tested cases.

---

## Section-Aware Chunking

The **Section** column shows a passage label. **By Section** controls how results are grouped, with one row per paper. Neither identifies the original heading in a PDF.

### Paged PDFs

The [chunker](../src/utils/chunker.ts) checks the first 100 characters of each paragraph before adding the title. When it splits a long paragraph at sentence boundaries, it checks each fragment separately. It looks for whole English words, ignoring case. The first matching rule wins.

| Rule | Stored type | Section |
| --- | --- | --- |
| 1. `result`, `results`, `finding`, `findings`, `discussion`, `conclusion`, `analysis` or `implications` | `findings` | Results |
| 2. `method`, `approach`, `data`, `study`, `sample`, `participant`, `participants`, `procedure` or `design` | `methods` | Methods |
| 3. No match | `content` | Content |

For example, a separate paragraph under *Results* reads “By the sixth week, 32 of the 40 nests along the river were occupied, compared with 18 in the first week.” It displays as **Content**. If the extractor joins the heading to the paragraph, the word *Results* changes the label. Conversely, “Earlier findings informed the study design” triggers **Results** even in an introduction.

### Unpaged text

For text without page boundaries, such as a PDF cache, `splitIntoSemanticSections` looks for the first line break followed by a findings heading such as *Results* or *Discussion*. If the break is past character 500, the chunker labels the earlier text `methods` and the rest `findings`, keeping only parts longer than 300 characters. Without a usable split it chunks the body as `content`. Any page numbers on this path are estimates.

The [table](../src/ui/result-rows.ts) displays `summary` as **Abstract** even when it contains only the title. Child note passages display as **Note**.

### References Filtering

Full Document mode keeps reference lists out of the index without cutting the document at them (`src/utils/references.ts`, issue #68).

**Why the header is found on raw lines.** Zotero's PDFWorker returns each page with one paragraph per line, separated by a single newline, never a blank line. `extractParagraphsFromPage` therefore merges every line that does not end a sentence into the next one, which glues a short "References" line to the back matter before it ("Conflicts of Interest: none declared References Smith J…") and to the first entries after it. Measured on 30 real PDFs, a header test on the merged paragraph matched in 0 of the 24 papers that have a references line. The header is detected on the page's raw lines instead, and located again inside the merged paragraph by the raw line that precedes it.

```
┌─────────────────────────────────────────────────────────────────────┐
│                    REFERENCES REGION                                 │
├─────────────────────────────────────────────────────────────────────┤
│  Page 1-6: Abstract ... Conclusion             ✓ INDEXED             │
│            (rule outside the region: only numbered entries with      │
│             an author and a year are skipped)                        │
│  Page 7:   Discussion paragraph                ✓ INDEXED             │
│            "Conflicts of Interest: none"       split off, kept       │
│            References                          ← region starts here  │
│            Smith J, Jones A (2021) ...         ✗ SKIPPED             │
│  Page 8:   More entries                        ✗ SKIPPED             │
│  Page 9:   Appendix A. Interview protocol...   ✓ INDEXED             │
│            (rule inside the region: only reference blocks are        │
│             skipped, everything else stays)                          │
└─────────────────────────────────────────────────────────────────────┘
```

- **Headers**: References, Reference, References and Notes, Bibliography, Works Cited, Literature Cited, Références, Bibliographie, Referências, Bibliografia, Referencias, Bibliografía, Literatur, Literaturverzeichnis; optionally numbered ("7. References") or followed by a colon.
- **No cutoff**: from the header on, the rest of the document is the references region, but every page is still read. Appendices, author notes and later chapters (books with references per chapter) are indexed.
- **Inside the region** a paragraph is skipped when it starts with an author entry and has a year in its first 300 characters, or when it is dense with reference signals: at least 2, and at least one per 60 characters. Signals are years, `volume:pages`, DOIs and author names in the three orders styles use ("Smith, J. A.", "Hotez PJ,", "S. E. Shladover"). A paragraph with a single citation stays, so prose after a contents line that happens to read "References" survives.
- **Outside the region** only a numbered entry ("[12] Smith, J.", "3. Hotez PJ,") with a year in its first 300 characters is skipped. That catches reference lists printed without a header while leaving numbered lists and sentences such as "Smith, J. A. (2021) showed…" in the index.
- **Segmentation is untouched**: only the paragraph holding the header is split; every other paragraph keeps its exact text. The content hash (computed from chunk text) and [embedding reuse](#embedding-reuse-on-re-index) depend on that, so re-extracting an item re-embeds only the text the filter now keeps or drops.

Measured against the previous filter on 100 random PDFs that were not used for tuning:

| | Before | After |
|---|---|---|
| Body text skipped (pages 2 up to the references) | 5.5% | 0.3% |
| Text after the header indexed, articles (includes appendices and bios) | 39.6% | 25.6% |
| Papers at the 100-chunk cap | 33 | 29 |

Before this, a references header was only recognised when it happened to stand alone (blank-line text or a header that ended its page), and then every later page was skipped; citation patterns such as `(2021).`, `Vol. 12` or `doi:` ran on every paragraph and dropped whole merged paragraphs of body text for a single hit.

---

## Performance Optimizations

### Embedding Cache

The main store owns one cache and one pending load. All interfaces use
`getAllCached(libraryId, modelId, generation)` with the active model. The no-argument
form uses the active model. The cache key includes the mode and note setting. An unresolved
library ID returns no candidates. A cold library request restricts the
SQL query, while a warm model-wide cache can serve any library by filtering.

Compatible callers share a load. An incompatible request waits, rechecks
its scope and releases the previous cache before loading another partition.
A successful empty index can be cached. Writes and reconnects invalidate the
cache. Each writer announces its batch before entering SQLite. Readers
check the index generation and source filter before returning results.

Search checks the generation across inputs, candidate scoring, Similar's
source and target passages, keyword backfill and excerpt retrieval. A
conflict discards that attempt. The service waits for any active batch
outside the maintenance lock, then retries the entire request. It reuses
only the input vectors for the same model. Other index errors and model
changes propagate to the caller. Keyword mode skips inference and vector
loads. Its automatic choice of groups still requires committed coverage.

The first read leaves writers free to proceed. Concurrent retries can defer
new writes for up to 200 ms in total before SQLite admission. A waiting
writer gets the next turn. Expiry releases the writer and the generation
checks still apply. Repeated invalidations trigger a short backoff. The
two-second recovery budget starts at the first conflict. The dialogs show
localized feedback and cancel obsolete requests. See the [scheduling
comparison](SEARCH_WRITE_COMPARISON.md) and [JavaScript options](API.md#search-during-indexing).

`loadForCache()` reads at most 1,024 passages per statement. Its cursor is
`(item_pk, chunk_index, model_id)`, including when the page ends inside a
paper. A library request scans the library's items first. The global path
can seek directly in the chunk primary key. Both use `onRow` and request
collection every two full pages in Gecko. The decoder writes normalized
`Float32Array` vectors into shared blocks. Each entry holds the stable
identity, local item ID, title, passage index, source, model and location.
Text and abstracts stay in SQLite until needed.

### SIMD scoring and JavaScript fallback

Semantic search, the vector part of hybrid search and Similar Documents
use the embedded WebAssembly kernel for 768 and 1,024 dimensions.
Keyword-only search bypasses vector scoring. The kernel processes at most
512 candidates at a time and shares only compiled code across requests.
Each request has private working memory. Large scans yield between blocks.

The SIMD scan produces a shortlist. A conservative rounding allowance
protects the threshold and both sides of the Kth score. A sample of up to
16,384 candidates bounds the selection cost. It counts distinct documents
for MaxSim and separate passages for location results. JavaScript computes
every reported score in the original order. Signed query scores, the zero
floor for Similar Documents, tied documents and matched passages retain
their existing semantics.

Set the global Zotero preference `zotseek.simd.enabled` to `false` to
force JavaScript. The default is `true`. Missing WebAssembly support,
unsupported or inconsistent vector lengths and kernel failures route the
entire scan through JavaScript. This preference controls search scoring
independently of ONNX Runtime and WebGPU.

The kernel and score bound derive from
[ZotSeek Lagrange at 70e1fcd](https://github.com/teav-lagrange/ZotSeek/tree/70e1fcdb4fc70cf83d2d01f8b32e2f26e3f9b422/src/core).
The [embedding cache](../src/core/embedding-cache.ts) reuses rows only if
the model and generation match and the cached scope covers the request.
For example, a cache for My Library cannot serve a group search.
These changes keep the existing SQLite schema and stored vectors.

### Embedding Reuse on Re-Index

The engine reuses vectors for identical passage text under the same item
and model. A new source key or verified page changes the fingerprint even
if the text stays the same. The writer updates provenance independently of
vector reuse. The [v34 checks](indexing/activation.md) distinguish source
reads, inference and committed changes.

### Performance Benchmarks

Record the model, runtime, hardware, number of passages, library scope and cache state when comparing runs. Time pipeline startup and encoding one passage separately from indexing an item. End-to-end search can include [pipeline startup](API.md#cold-start), query inference, loading and scoring vectors, and keyword retrieval in hybrid mode.

Two pre-Core reports describe different workloads. Neither establishes a latency target for Core.

- The [MacBook Pro M3 report](https://github.com/teav-lagrange/ZotSeek-Core/blob/4b92eac527e01c55e8aa244b1a534af51dac3d13/docs/SEARCH_ARCHITECTURE.md?plain=1#L423-L432) lists model loading, indexing one passage and indexing 40 passages across ten papers. It gives no passage lengths or startup conditions. Its first, subsequent and hybrid search entries lack a corpus size, library scope and cache state.
- The [Apple Silicon search report](https://github.com/teav-lagrange/ZotSeek-Core/blob/c3dbc380e1eb709c902949ae111f4d793594b188/README.md?plain=1#L879-L886) covers 2,601 papers and about 150,000 passages. It distinguishes loading the index, the first search after launching Zotero and later searches. The report does not identify the search model or the scope of each query.

---

## Embedding Model Registry

### Curated Model Set

The [model registry](../src/core/model-registry.ts) defines these models and their display labels. The labels describe the options in Settings. They provide no benchmark ranking for a particular library.

| Model ID | Label | Dims | Pooling | Prefixes | Bundled | Approx. size |
|----------|-------|------|---------|----------|---------|--------------|
| `nomic-embed-text-v1.5` | Nomic v1.5 (English, balanced) | 768 | mean | `search_query:` / `search_document:` | Yes | ~130 MB |
| `paraphrase-multilingual-MiniLM-L12-v2` | MiniLM multilingual (small, fast) | 384 | mean | none | No | ~135 MB |
| `multilingual-e5-base` | Multilingual E5 base | 768 | mean | `query:` / `passage:` | No | ~110 MB |
| `bge-m3` | BGE-M3 (top multilingual) | 1024 | cls | none | No | ~570 MB |

Each `ModelConfig` specifies:
- `dimensions` — embedding vector length; determines cosine-similarity space. Embeddings from different models are **not** interchangeable.
- `pooling` — `mean` averages all token embeddings; `cls` uses the `[CLS]` token. Must match the model's training setup.
- `queryPrefix` / `docPrefix` — instruction strings prepended to queries and documents respectively. Nomic and E5 use these to shift the embedding towards retrieval mode; MiniLM and BGE-M3 do not need them.
- `onnxFile` — path within the Hugging Face repo to the quantized ONNX file.
- `bundled` — `true` only for the default model shipped inside the XPI (`chrome://zotseek/content/models/`). Non-bundled models are downloaded into `zotseek-models/` inside the Zotero **profile** directory and served from `resource://zotseek-models/`.

  Downloads used to go to the Zotero **data** directory, and models still there are read from `resource://zotseek-models-legacy/` so they keep working. The data directory is the one users relocate to a NAS, an external drive or a synced folder, and reading hundreds of MB of ONNX weights over a network share stalls the load outright, so weights (which are re-downloadable and are not user data) no longer follow the library.

### Partitioned Search by Model

The store resolves the active model ID to `models.model_pk` and checks
its dimensions. Search reads `chunks` for that model and the permitted
source types. The model key is independent of the four requests available
in alpha-10.

Embeddings from different models live side-by-side in the `chunks` table but are never compared against each other. Switching the active model in preferences changes which partition the next search reads from — without deleting or invalidating the other partitions.

### Switching Models

Changing `zotseek.embeddingModel` selects the partition for subsequent searches.
The pipeline initializes the selected model on demand. Switching back reuses its saved vectors.

[Settings and model completion](indexing/status.md#zotero-counts-in-alpha-10)
share the [same selection rules](../src/core/index-counts.ts). The prompt
offers eligible work for the new model. On acceptance the writer resolves
the current population again. A configuration row can represent a failed
attempt, and its last successful date can precede an open incident.

### Model-Aware Indexing and find_similar

Manual updates recheck every source in the frozen request. Unchanged
successful requests with passages and no pending flags skip inference
and writing. A pending retry always permits a new manual check.

Zotero loads item data for each requested library before the engine checks tags
or reads fields. Semantic and similar searches load metadata for the libraries
represented in their top results. Concurrent loads share a promise.

`getItemChunksByIdentity()` retrieves all passages for the source paper and
active model in one ordered statement. Similar Documents scores them against
candidates from the same model partition, including single-passage sources.

To fill gaps for the active model, accept the prompt after switching models or choose **Complete the model** in **Settings → ZotSeek**. The count covers eligible papers already known to the index.

To include new papers and refresh changed items, right-click a paper and choose **ZotSeek → Update Entire Library** or click **Update Index** in **Settings → ZotSeek**. Both follow the configured library scope and preserve other models’ embeddings. The **Open ZotSeek** toolbar button opens search.

### Server-Backed Embeddings

Issue #42 adds a second `runtime` to `ModelConfig` alongside the in-process ChromeWorker: `'server'`, which delegates embedding generation to a local OpenAI-compatible inference server (LM Studio, Ollama, llama.cpp or vLLM), all of which expose `POST /v1/embeddings` and `GET /v1/models` on localhost.

**Provider branch:** `EmbeddingPipeline.init()` reads the active model's `runtime` and initializes one of two code paths. Both converge on the same `embed()` / `embedDocuments()` call surface used by the rest of the search engine, so callers never branch on runtime themselves:

```
                         getActiveModel()
                                │
                                ▼
                       ┌─────────────────┐
                       │  model.runtime  │
                       └────────┬────────┘
                   'onnx'       │        'server'
             ┌──────────────────┴──────────────────┐
             ▼                                      ▼
     initWorker()                          initServerClient()
     ChromeWorker + Transformers.js         ServerEmbeddingClient
     (WASM, in-process)                     (HTTP, loopback-only)
             │                                      │
             ▼                                      ▼
     per-chunk embed, one retry            probe() checks dims match
             │                              ModelConfig.dimensions,
             │                              then embed() in groups
             │                              of 32 chunks/request
             └──────────────────┬───────────────────┘
                                ▼
                    embedChunks() (src/core/indexing-batch.ts)
                    shared by indexLibrary, auto-index,
                    and reindexForActiveModel
```

**Request batching:** the server runtime groups chunks into requests of `SERVER_EMBED_GROUP = 32` (`embedChunks()` in `src/core/indexing-batch.ts`), one HTTP round-trip per group, rather than one request per chunk as the ONNX path does internally. This amortizes HTTP overhead across chunks; the response array is re-sorted by the `index` field the OpenAI embeddings API returns, so out-of-order responses cannot misalign chunk IDs with vectors.

**Server model IDs**

The preferences pane uses the same loopback origin and optional bearer token for discovery and the embedding probe. Changing either invalidates the probe. ZotSeek identifies a registration by its exact server model name, server origin and embedding dimensions. Updating a registration retains its ID, so a change of credentials preserves the `chunks.model_id` partition.

For a new registration, `sanitizeServerModelId()` proposes `server:<slug>`. If another registration owns that ID, ZotSeek appends the first available numeric suffix starting at `-2`. Existing IDs keep their original spelling and suffix, even if a shorter ID becomes available later.

**Prefix handling:** ZotSeek applies task prefixes (`search_query: ` / `search_document: ` style instruction strings), not the server. `inferServerPrefixes(serverModelName)` guesses sensible defaults from the model name (`nomic` → Nomic-style prefixes, `e5` → E5-style prefixes, otherwise none) at Add-model time in Settings, and the fields are editable before confirming. The chosen prefixes are stored on the `ServerModelEntry` and applied client-side via the same `applyPrefix()` helper used for ONNX models, so the server always receives already-prefixed text and never needs to know about prefixes itself. The family-to-prefix table lives entirely in `inferServerPrefixes()` in `model-registry.ts`; it is a simple name-substring heuristic, not a lookup against real model metadata, so it can guess wrong for unlisted families, which is why the Settings UI always allows a manual override before Add.

**Server failures.** The client retries network failures and HTTP 5xx responses after 2, 5 and 15 seconds. The timeout is 30 seconds or 2 seconds per input, whichever is longer, up to 64 seconds. A slow group is halved until it succeeds or a group of eight or fewer still times out. HTTP 400, 413 and 422 trigger a split down to the rejected passages. Authentication errors and unavailable servers stop the run. The indexing engine keeps the original model and commits healthy items under the usual partial-write rules.

**Dimension-mismatch guard:** `initServerClient()` calls `client.probe()` (a one-text `/v1/embeddings` call) on every pipeline init and compares the returned vector length against the `dimensions` recorded on the `ModelConfig` when the model was added. A mismatch (the server operator swapped the model behind that name) throws immediately, before any chunk is embedded, rather than silently writing wrong-length vectors into the `chunks` table. The error message tells the user to remove and re-add the model in Settings, which re-probes and records the new dimension count (a re-index is then required, since the old vectors are no longer comparable).

**Loopback enforcement:** every request URL, not just the configured base URL, passes through `assertLoopbackUrl()` at request time, which allow-lists `127.0.0.1`, `localhost` and `[::1]` and rejects everything else, including a redirect target (`fetch` is called with `redirect: 'error'`, so a redirect off-loopback aborts rather than being followed). There is no preference to disable this check.

---

## Database Schema

Core opens `zotseek-core-v34.sqlite` on a dedicated connection. `items`
and `models` identify a paper and vector space. `chunks` stores passages
shared by that pair. `item_models` tracks success and pending flags per
request. `metadata` holds the owner, schema version and last duration.

See the [SQLite reference](DATABASE.md) for the annotated SQL, table and
column catalogs, ER diagram and Merise logical data model.

### Stable Identity

Core identifies an item by its Zotero key and library scope (`user` or
`group:<groupID>`). The group ID comes from the server. The
[identity resolver](../src/core/identity-resolver.ts) maps these stable
keys to local Zotero IDs at runtime. Within the index, `item_pk` links
the item to its passages and coverage.

[Item access](../src/core/item-access.ts) checks library readiness and verifies
the stable pair against the current local item in both directions. Each search
checks parents before ranking, including on a warm cache. Find Similar also
checks its source before reading passages. If access changes while branches
are running, the service can retry the request before returning results.

Open windows recheck the displayed items on activation, on relevant Zotero
notifications and before acting on results. A stale list is cleared. A new
search can fill every slot with available items. See the [access replay](indexing/status-replay.md#access-checks-for-alpha-10)
for loading, temporary loss of identity and group removal.

### Per-Model Embeddings

A paragraph can span several passages. Search selects the active model’s
vectors before comparing them. Read coverage for that same model since
a paper can be complete under one model and truncated under another.

### Note Identity

Every note passage has a `chunks.note_key`. A stale key falls back to
the parent item. A note excerpt has no page.

### PDF Sources

Every attached PDF and HTML snapshot is read separately in Full text.
Each passage retains its `attachment_key`, including passages read from
cache. Only verified physical PDF pages carry page numbers. Blank pages
keep their place. An unreadable page prevents a successful refresh.
A supplement cannot replace a missing main document.

The dialog, REST and MCP resolve the attachment in the paper’s library and check
the parent before offering a reader target. A missing or stale key leaves the
paper as the target. An annotation uses its own attachment and annotation keys.

---

## Query Analysis

[HybridSearchEngine.analyzeQuery](../src/core/hybrid-search.ts) uses
heuristics to choose the two hybrid weights. Starting at 50% semantic, add
each matching adjustment once in percentage points, then clamp the result
to 20–80%. The keyword weight is the remainder. An explicit valid weight
overrides automatic analysis.

| Trigger | Change to semantic weight |
| --- | ---: |
| Year from 1900 through 2099 | −15 |
| A word of at least two ASCII letters followed by `et al`, `&` or `and` (case-insensitive) | −20 |
| Whole word of at least two uppercase ASCII letters | −10 |
| Straight double quote or apostrophe anywhere | −15 |
| Any of `<`, `>`, `=` | −10 |
| At most two whitespace-separated tokens, one of length 1–3 | −10 |
| Starts with `what`, `how`, `why`, `when`, `where`, `which` or `who` | +15 |
| At least four tokens, without a year or author pattern | +10 |
| Contains `related to`, `similar to`, `about`, `regarding` or `concerning` | +10 |

| Input | Rules that fire | Semantic / keyword |
| --- | --- | --- |
| `Smith 2023` | Year alone (50 − 15). Both tokens exceed three characters. | 35% / 65% |
| `Smith & Jones` | Author pattern (50 − 20) | 30% / 70% |
| `Smith and Jones` | Author pattern (50 − 20) | 30% / 70% |
| `trust and safety` | False positive for the same author pattern (50 − 20) | 30% / 70% |
| `where do wetlands form` | Question and four tokens (50 + 15 + 10) | 75% / 25% |
| `air` | Short term (50 − 10) | 40% / 60% |
| `related to rivers` | Conceptual phrase (50 + 10) | 60% / 40% |
| `how does AI affect trust` | Question, five tokens and acronym (50 + 15 + 10 − 10) | 65% / 35% |
| `PRISMA 2020 guidelines` | Acronym and year (50 − 10 − 15) | 25% / 75% |
| `Smith's AI 2023` | Apostrophe, acronym and year (10%, raised to 20%) | 20% / 80% |
| `which studies are related to rivers` | Question, six tokens and conceptual phrase (85%, capped at 80%) | 80% / 20% |

### Resolving Keyword Matches to Papers

Zotero's quick search returns whichever item holds the matching text. For a
phrase in a PDF that is the attachment; for a phrase in a note it is the note.
Neither is a result ZotSeek can rank, so every match is resolved to the item it
belongs to before anything else happens:

```
Zotero.Search (quicksearch-everything)
        │
        ▼
  matched items ──── attachment ──┐
                     note ────────┼──► the paper it hangs from
                     annotation ──┘
                     regular item ───► itself
                     standalone note/attachment ───► dropped (nothing indexed)
        │
        ▼
  drop books (zotseek.excludeBooks), read from the RESOLVED item's type
        │
        ▼
  dedupe by resolved item (11 matching PDFs on one paper = 1 result)
        │
        ▼
  relevance scoring below, then top K
```

The book filter checks the resolved paper’s type. Deduplication prevents
several matching attachments from using several slots. Single searches and
OR limit each library to 5,000 distinct parents before relevance scoring.
AND lifts that limit as well as the per-input result limit.

Grandchildren resolve in one step: an annotation hangs off an attachment, and
what it resolves to is the paper at the top of that chain, not the PDF.

#### Annotation matches keep their annotation

Resolution used to discard *what* matched along with the child. For a PDF or a
note that is harmless, because the back-fill (see `backfillKeywordHits`) finds
the indexed passage holding the query's words. Annotation comments are not
indexed, so for a phrase that exists only in a comment no passage holds it, and
the back-fill fell back to the passage closest in meaning, which was usually
unrelated (issue #65).

The keyword leg therefore keeps, per paper, the matched annotation covering the
most query terms (comment and highlighted text counted together), and a
keyword-only hit shows it when it covers more terms than the chosen passage:

```
keyword-only hit with a matched annotation
        │
        ├── annotation terms >  passage terms ──► excerpt = comment + “highlight”
        │                                         textSource 'annotation', page from
        │                                         annotationPosition.pageIndex, opens
        │                                         the reader on the annotation
        └── annotation terms <= passage terms ──► the passage stays
```

`keyword` mode reads no passages, so a matched annotation is always the excerpt
there. Rows the semantic leg also found keep their semantic chunk. The logic is
pure and tested in `src/core/keyword-annotations.ts`; the `'annotation'`
`TextSourceType` is never written to the database.

### Keyword Scoring

For keyword-only results, we calculate relevance scores based on:

```
Base score: 0.50 (any match)

Bonuses:
├── Title match:     +0.30 × (matched_terms / total_terms)
├── All in title:    +0.15 (if ALL query terms appear in title)
├── Year match:      +0.15 (if query contains the paper's year)
└── Author match:    +0.10 (if query matches author last name, 3+ chars)

Maximum: 1.00 (100%)
```

---

## Configuration

### Search Settings

| Preference | Default | Description |
|------------|---------|-------------|
| `hybridSearch.mode` | `"hybrid"` | `"hybrid"`, `"semantic"`, or `"keyword"` |
| `hybridSearch.semanticWeightPercent` | `50` | Manual weight from 0 (keyword) to 100 (semantic) when auto-adjustment is off. |
| `hybridSearch.rrfK` | `60` | Positive integer. Larger values reduce the relative advantage of higher ranks. |
| `hybridSearch.autoAdjustWeights` | `true` | Adjust the weight for each query. An explicit request weight takes priority. |
| `minSimilarityPercent` | `30` | Minimum similarity of semantic matches |

### Chunking Settings

| Preference | Default | Description |
|------------|---------|-------------|
| `indexingMode` | `"full"` | `"abstract"` or `"full"` |
| `maxTokens` | `2000` | Estimated token budget per chunk |
| `maxChunksPerPaper` | `100` | Max chunks per paper |

### Chunk Size Trade-offs (Empirical Analysis)

A [pre-Core study](https://github.com/teav-lagrange/ZotSeek-Core/blob/a9e6e08e054519d947f7ca76d26fc9a04dcfde47/docs/SEARCH_ARCHITECTURE.md?plain=1#L902-L920) compared `maxTokens=512` and `maxTokens=2000`. It reported 486 citation-based queries across 646 papers. The [evaluation script](https://github.com/teav-lagrange/ZotSeek-Core/blob/7b8b721968c146bab7b0c25ee0f1c8f642429113/eval/run-eval.mjs) used `nomic-ai/nomic-embed-text-v1.5` in FP32. It grouped citations by source paper, queried with the title and any available abstract, excluded the source and treated indexed papers it cited as relevant.

The table uses the published rounded scores. The difference is the score at 512 minus the score at 2,000. The relative change divides that difference by the score at 2,000.

| Metric | 512 | 2,000 | Difference in score | Relative change |
| --- | ---: | ---: | ---: | ---: |
| Mean reciprocal rank (MRR) | 0.2514 | 0.2550 | −0.0036 | −1.41% |
| Recall@10 | 0.3014 | 0.3095 | −0.0081 | −2.62% |
| NDCG@10 | 0.2177 | 0.2236 | −0.0059 | −2.64% |

For example, recall fell by 0.81 percentage points, from 30.95% to 30.14%.

**Indexing time.** A separate Zotero WASM test covered 50 papers. At 512 the report lists 99.0 passages per paper and 22.1 minutes in total. At 2,000 it lists 93.9 passages per paper and 23.9 minutes. Moving from 512 to 2,000 added 1.8 minutes (8.14% relative to 22.1 minutes). The report omits the timing run’s hardware, model and initial cache state. The totals cannot isolate per-passage encoding time.

The [evaluation chunker](https://github.com/teav-lagrange/ZotSeek-Core/blob/7b8b721968c146bab7b0c25ee0f1c8f642429113/eval/lib/chunker.mjs#L166) defaulted to 200 passages per paper. The timing report does not specify the cap used in Zotero. The repository lacks the input corpus and raw per-query results. The published averages alone cannot establish statistical significance or identify a bottleneck.

---

## Summary

ZotSeek combines:

1. **Semantic Understanding** - AI embeddings capture meaning, not just keywords
2. **Keyword Precision** - Zotero's search finds exact author/year/term matches
3. **Intelligent Fusion** - RRF combines both without score normalization
4. **Section labels** - The chunker estimates a passage’s role from its text
5. **Performance** - Optimized chunking and caching for fast searches

This hybrid approach gives you the best of both worlds: finding conceptually related papers while still being able to search for specific authors, years, and technical terms.

