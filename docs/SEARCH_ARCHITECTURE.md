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
can start without loading a model. A dialog can reuse its last displayed
results only while its query, settings, model and index generation still match.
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
reading vectors. Each library contributes up to 5,000 resolved keyword
candidates, ranked together. A failure to run a search propagates to the
caller. A successful search with no matches returns an empty list.

Book exclusion uses live Zotero item IDs before SIMD or JavaScript ranks
candidates, including similar documents. The keyword branch checks the
owning item's type. Each branch can supply at least the requested result
limit. In passage view, fusion assigns keyword evidence to the semantic
passages of the same item. Only items absent from the semantic branch need
a separate keyword row and an excerpt lookup.

`src/core/indexing-engine.ts` admits one writer at a time. Library rebuilds reserve the writer before either prompt. Refusing leaves the old index and pending scope intact. A failed compacting move reopens the original file before deferred cleanup. The writer collects automatic
changes received while busy, resolves the latest items by ID and drops deleted
items before replay. `process()` handles batches of up to ten items. Each
batch calls `writeIndexBatch()` in `src/core/indexing-batch.ts` to reuse or
generate vectors, check the active model and item identities, and commit
through a single `putBatch()` call. Each insert binds up to 36 passages
(13 parameters each, within the 480-parameter budget). All inserts and any replacements share one transaction.
Only a completed transaction advances
the recorded item count. Repair reads the original extraction policy in
`src/core/index-repair.ts`.

When automatic indexing or note backfill runs in abstract mode, it reads the
active model's stored body text and chunk numbers for change detection. It
keeps those rows, vectors and page coverage in place, even with the PDF offline.
New summary and note chunks use free slots. A collision rolls back the batch.
The store resolves each inserted item by its unique library and item keys so
an unrelated full-text write on the same connection cannot change its identity.

A new index starts at v33 with `schema_owner=zotseek-core`. [The schema guard](../src/core/index-schema.ts) checks ownership, version and columns. If no Core file exists, only a compatible v10 `zotseek.sqlite` can seed it. Core uses a SQLite snapshot, adds the nullable PDF key and stamps the copy in a transaction. The new file is published after validation. [Upgrade instructions](USER_GUIDE.md#back-up-or-upgrade-an-index) cover alpha-2 and other incompatible indexes.

The bulk and automatic controllers in `src/ui/` translate engine events into
progress messages. `src/core/indexing-resume.ts` validates the saved scope and
resolves it against the current library before prompting. Resumed rebuilds
select missing items without clearing the index again. A notes backfill uses
the original library IDs. Repair markers apply only to the active model.
When Zotero grants a quit, Core stops the writer before progress windows
unload. Explicit cancellation clears the matching marker. During a restart,
the new bootstrap waits for the old store to finish closing, even if the
disable callback timed out.

`src/core/index-cleanup-observer.ts` captures the identity of a deleted or
trashed item before the host can forget it. The engine drains deferred
deletions before replaying automatic changes, including when a writer fails.
A trash notification deletes passages only if the stable identity is still
in Zotero's deleted items table inside the cleanup transaction. Permanent
deletions use the captured identity without that check.
Leaving a group invalidates local IDs and preserves its embeddings. An
explicit orphan purge removes chunks, model coverage and item rows in one
transaction for the reserved `orphan` library key.

Normal indexing and searches share the existing embedding pipeline and
SQLite store. Maintenance operations, including switching models and
compacting the database, wait for active queries to finish before admitting
new ones. Stores on the same connection share attachment checks and wait
for file replacement to finish before starting a new read. After a failed
move, compaction reopens the original file.

A rebuild requires two confirmations. The second names the scope to
repopulate. The writer selects eligible items and prepares the active
model before clearing the index. The clear removes all libraries, all models
and the last writing mode and duration in one transaction. Schema and migration
metadata survive. Subsequent batches cover only the confirmed scope and active
model. Cancelling after the clear can leave a partial index.

The plugin offers three search modes.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                        SEARCH ARCHITECTURE OVERVIEW                          │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│                              USER QUERY                                      │
│                                  │                                           │
│                                  ▼                                           │
│                       ┌───────────────────┐                                  │
│                       │   Query Analyzer  │                                  │
│                       │   (Auto-weights)  │                                  │
│                       └─────────┬─────────┘                                  │
│                                 │                                            │
│              ┌──────────────────┼──────────────────┐                         │
│              │                  │                  │                         │
│              ▼                  ▼                  ▼                         │
│    ┌─────────────────┐ ┌───────────────┐ ┌─────────────────┐                │
│    │ 🧠 Semantic      │ │ 🔗 Hybrid     │ │ 🔤 Keyword      │                │
│    │ (Embeddings)    │ │ (RRF Fusion)  │ │ (Zotero Search) │                │
│    └────────┬────────┘ └───────┬───────┘ └────────┬────────┘                │
│             │                  │                  │                          │
│             │         ┌───────┴───────┐          │                          │
│             │         │               │          │                          │
│             ▼         ▼               ▼          ▼                          │
│    ┌────────────┐ ┌────────────┐ ┌────────────┐ ┌────────────┐             │
│    │ Cosine     │ │ Semantic   │ │ Keyword    │ │ Title/     │             │
│    │ Similarity │ │ Results    │ │ Results    │ │ Author/    │             │
│    └────────────┘ └─────┬──────┘ └─────┬──────┘ │ Year Match │             │
│                         │              │        └────────────┘             │
│                         └──────┬───────┘                                    │
│                                │                                            │
│                                ▼                                            │
│                    ┌───────────────────────┐                                │
│                    │  Reciprocal Rank      │                                │
│                    │  Fusion (RRF)         │                                │
│                    │                       │                                │
│                    │  score = Σ 1/(k+rank) │                                │
│                    └───────────┬───────────┘                                │
│                                │                                            │
│                                ▼                                            │
│                    ┌───────────────────────┐                                │
│                    │   RANKED RESULTS      │                                │
│                    │   with indicators:    │                                │
│                    │   🔗 Both sources     │                                │
│                    │   🧠 Semantic only    │                                │
│                    │   🔤 Keyword only     │                                │
│                    └───────────────────────┘                                │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## Search Modes

### 🔗 Hybrid (Recommended)

Combines semantic understanding with exact keyword matching for best results.

| Query Type | Pure Semantic | Pure Keyword | Hybrid |
|------------|---------------|--------------|--------|
| "trust in AI" | ✅ Great | ❌ Poor | ✅ Great |
| "Smith 2023" | ❌ Poor | ✅ Great | ✅ Great |
| "RLHF" | ⚠️ Maybe | ✅ Exact only | ✅ Both |
| "automation bias healthcare" | ✅ Good | ⚠️ Partial | ✅ Best |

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

RRF is a technique for combining ranked lists from different search systems without requiring score normalization or tuning.

```
                    RECIPROCAL RANK FUSION (RRF)
                    ════════════════════════════

    Formula:  RRF_score(doc) = Σ 1/(k + rank_i)

    Where:
    • k = constant (default: 60, from original RRF paper)
    • rank_i = document's rank in each result list

    ┌─────────────────────────────────────────────────────────────────┐
    │ EXAMPLE: Query "Smith automation bias healthcare"               │
    ├─────────────────────────────────────────────────────────────────┤
    │                                                                 │
    │ SEMANTIC SEARCH (by similarity):                                │
    │ ┌────┬──────────────────────────────────────────┬─────────┐    │
    │ │Rank│ Paper                                    │ Score   │    │
    │ ├────┼──────────────────────────────────────────┼─────────┤    │
    │ │ 1  │ Automation bias in clinical AI systems   │ 89%     │    │
    │ │ 2  │ Human-AI decision making in medicine     │ 85%     │    │
    │ │ 3  │ Trust calibration for automated systems  │ 82%     │    │
    │ └────┴──────────────────────────────────────────┴─────────┘    │
    │                                                                 │
    │ KEYWORD SEARCH (by relevance):                                  │
    │ ┌────┬──────────────────────────────────────────┬─────────┐    │
    │ │Rank│ Paper                                    │ Score   │    │
    │ ├────┼──────────────────────────────────────────┼─────────┤    │
    │ │ 1  │ Smith, J. - "Bias in ML systems"         │ 95%     │    │
    │ │ 2  │ Automation bias in clinical AI systems   │ 90%     │    │
    │ │ 3  │ Healthcare AI ethics review              │ 85%     │    │
    │ └────┴──────────────────────────────────────────┴─────────┘    │
    │                                                                 │
    │ RRF FUSION (k=60):                                              │
    │ ┌────────────────────────────────────────────────────────────┐ │
    │ │                                                            │ │
    │ │ "Automation bias in clinical AI systems"                   │ │
    │ │   Semantic: rank 1 → 1/(60+1) = 0.0164                    │ │
    │ │   Keyword:  rank 2 → 1/(60+2) = 0.0161                    │ │
    │ │   TOTAL: 0.0325  ← HIGHEST (appears in BOTH!)             │ │
    │ │                                                            │ │
    │ │ "Smith, J. - Bias in ML systems"                          │ │
    │ │   Semantic: not found → 0                                  │ │
    │ │   Keyword:  rank 1 → 1/(60+1) = 0.0164                    │ │
    │ │   TOTAL: 0.0164                                           │ │
    │ │                                                            │ │
    │ │ "Human-AI decision making in medicine"                     │ │
    │ │   Semantic: rank 2 → 1/(60+2) = 0.0161                    │ │
    │ │   Keyword:  not found → 0                                  │ │
    │ │   TOTAL: 0.0161                                           │ │
    │ │                                                            │ │
    │ └────────────────────────────────────────────────────────────┘ │
    │                                                                 │
    │ FINAL RANKING:                                                  │
    │ 1. 🔗 Automation bias in clinical AI   (0.0325) - BOTH        │
    │ 2. 🔤 Smith, J. - Bias in ML systems   (0.0164) - Keyword     │
    │ 3. 🧠 Human-AI decision making         (0.0161) - Semantic    │
    │                                                                 │
    └─────────────────────────────────────────────────────────────────┘
```

### Why RRF?

| Property | Benefit |
|----------|---------|
| **No score normalization** | Works on ranks, not raw scores |
| **No tuning required** | k=60 works well across domains |
| **Robust** | Top results from ANY source get boosted |
| **Production-proven** | Used by Elasticsearch, Vespa, Pinecone |

### Result Indicators

| Icon | Meaning | Interpretation |
|------|---------|----------------|
| 🔗 | Found by BOTH | High confidence - matches semantically AND by keywords |
| 🧠 | Semantic only | Conceptually related but may use different terminology |
| 🔤 | Keyword only | Retrieved by Zotero search. An indexed passage can still supply an excerpt and a score. |

### The Similarity Threshold

The **Min similarity** preference (`zotseek.minSimilarityPercent`, and the `minSimilarity` option on the search APIs) is a floor on **cosine similarity to the query vector**. It is applied inside the semantic leg, before fusion: `SearchEngine.search()` drops every item whose best chunk scores below it, so nothing sub-threshold ever reaches RRF.

It is deliberately **not** applied to the fused result set, which means a keyword-only hit is never removed by it.

```
    QUERY: "RCIS 2025"

    SEMANTIC LEG                        KEYWORD LEG
    ┌──────────────────────────┐        ┌──────────────────────────┐
    │ cosine vs query vector   │        │ literal string present   │
    │ threshold applied HERE   │        │ in title/notes/PDF text  │
    │ (sub-threshold dropped)  │        │ no threshold applies     │
    └────────────┬─────────────┘        └────────────┬─────────────┘
                 │                                   │
                 └──────────────┬────────────────────┘
                                ▼
                        ┌───────────────┐
                        │  RRF FUSION   │   ← no second threshold pass
                        └───────┬───────┘
                                ▼
                     back-fill keyword-only hits
                     (score + citable chunk, for display)
```

**Why the two legs are judged differently.** A keyword hit exists because the query string is literally present in the item. The back-filled cosine attached to it measures something else entirely: how close the *meaning* of the item is to the query string. For a rare literal — a conference acronym, a grant number, a dataset name — that number is close to noise, and the paper containing the string can easily score 0.2 against it. Rejecting the hit on that basis throws away the strongest evidence in the result.

Measured on a 15,000-item library with the threshold at the user's 70%: `RCIS 2025` in hybrid mode returned **0 results**, while the same query at 0.3 returned 10, including the article whose note contains the string. Ordinary semantic queries were unaffected either way.

For a keyword-only hybrid hit, `scoreItems` can add a passage and its cosine using the active model’s stored vectors. This leaves `source` and the ranking unchanged. Without a usable vector, `semanticScore` stays `null`.

### Which Chunk Represents a Keyword Hit

The back-fill also decides which passage the result shows, and cosine is the wrong judge of that for the same reason it is the wrong filter. Scoring the item's chunks against the query vector and taking the closest picked a passage that merely *read* like the query: for `RCIS 2025` it chose a Methods chunk at 0.456 and reported page 6, while the string lives only in a note. A result that points at a page the words are not on is worse than one that points nowhere.

Candidate chunks are therefore ranked by **how many distinct query terms the chunk text contains**, descending, with cosine breaking ties:

```
    keyword-only hit, item's chunks:

    chunk 12  Methods    terms: 0   cosine 0.456   ──┐
    chunk 31  Findings   terms: 0   cosine 0.441     │  ranked below
    chunk 44  Note       terms: 2   cosine 0.437   ──┴─▶ CHOSEN
```

- **Terms** are the same tokens the keyword relevance scorer uses (`keywordTerms()`: lowercased, split on whitespace, single characters dropped, each counted once), so a chunk repeating one word cannot outrank one carrying the whole phrase.
- **When no chunk contains any term** — a hit matched on a tag or a creator, say — every candidate sits at zero and the ranking collapses to plain MaxSim, which is the pre-1.22.0 behaviour. There is no separate fallback path.
- **Semantic hits are untouched.** Where the semantic leg found the item, its closest chunk *is* the reason it matched, so no term map is supplied and nothing changes.

The term counts come from `VectorStoreSQLite.getChunkTextsContaining()`, which reads only the chunks of the items on the current result page (`item_pk IN (...)`) that literally contain a term. The item scope is load-bearing, not an optimisation: a 15,000-item library holds over 200,000 chunks, and a `LIKE` across all of them takes seconds, while the scoped read measures 15-42 ms for 20 items. Every term is bound as a parameter with its `%` and `_` escaped, so a query containing SQL wildcards matches them literally instead of matching everything.

Consequences worth knowing:

| Mode | Effect of `minSimilarity` |
|------|---------------------------|
| `semantic` | Filters the whole result set — every result is a similarity |
| `hybrid` | Filters the semantic leg only; keyword matches always pass |
| `keyword` | No effect — nothing is compared against the query vector |

---

## Multi-Query Search

ZotSeek supports combining up to 4 search queries with AND/OR logic to find papers at the intersection of multiple topics.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                      MULTI-QUERY SEARCH ARCHITECTURE                        │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                             │
│  USER INPUT:                                                                │
│  ┌───────────────────────────────────────────────────────────────────────┐ │
│  │ Query 1: "machine learning"                                           │ │
│  │ Query 2: "healthcare"                                                 │ │
│  │ Query 3: "ethics"                                                     │ │
│  │ Operator: AND (Minimum formula)                                       │ │
│  └───────────────────────────────────────────────────────────────────────┘ │
│                               │                                           │
│                               ▼                                           │
│  PARALLEL EXECUTION:                                                       │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────┐            │
│  │ Search Q1       │  │ Search Q2       │  │ Search Q3       │            │
│  │ "machine        │  │ "healthcare"    │  │ "ethics"        │            │
│  │  learning"      │  │                 │  │                 │            │
│  └────────┬────────┘  └────────┬────────┘  └────────┬────────┘            │
│           │                    │                    │                      │
│           ▼                    ▼                    ▼                      │
│  ┌───────────────────────────────────────────────────────────────────────┐ │
│  │ Paper A: [0.85, 0.72, 0.68]  ← scores from each query                 │ │
│  │ Paper B: [0.91, 0.45, null]  ← missing Q3 = excluded by AND           │ │
│  │ Paper C: [0.78, 0.81, 0.75]  ← all queries match                      │ │
│  └───────────────────────────────────────────────────────────────────────┘ │
│                               │                                           │
│                               ▼                                           │
│  SCORE COMBINATION (AND with Minimum formula):                             │
│  ┌───────────────────────────────────────────────────────────────────────┐ │
│  │ Paper A: min(0.85, 0.72, 0.68) = 0.68                                 │ │
│  │ Paper B: EXCLUDED (doesn't match all queries)                         │ │
│  │ Paper C: min(0.78, 0.81, 0.75) = 0.75  ← HIGHEST                      │ │
│  └───────────────────────────────────────────────────────────────────────┘ │
│                               │                                           │
│                               ▼                                           │
│  FINAL RANKING:                                                            │
│  ┌───────────────────────────────────────────────────────────────────────┐ │
│  │ 1. Paper C: 75% (78|81|75)  ← combined score (per-query scores)       │ │
│  │ 2. Paper A: 68% (85|72|68)                                            │ │
│  └───────────────────────────────────────────────────────────────────────┘ │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

### AND/OR Combination

For each input, the semantic branch applies the user's threshold and keeps
the highest scoring passage per paper. A combined search considers up to
`max(100, finalTopK)` papers per input. The final limit applies after combining
and sorting. A single input in passage view still returns distinct passages.

The combination uses cosine similarity for semantic matches and normalized
keyword relevance for literal-only matches. A missing keyword score falls
back to the fusion score for ranking. Neither the fusion score nor a cosine
computed only to choose a keyword excerpt is tested against the threshold.
`combinedScore` drives display and sorting. `queryScores` describes each input,
using zero for a missing match. Membership is tracked separately so AND can
distinguish a missing input from an eligible zero score.

| Operator | Behavior | Result Set |
|----------|----------|------------|
| **AND** | Paper must match ALL queries | Intersection - stricter, fewer results |
| **OR** | Paper can match ANY query | Union - broader, more results |

**AND Mode:**
- Only papers appearing in ALL query results are included
- Combined score determined by the selected formula (see below)
- Best for finding papers at the intersection of multiple topics

**OR Mode:**
- Papers appearing in ANY query result are included
- Combined score = maximum score across all queries
- Best for broadening search with synonyms or related terms

### AND Combination Formulas

When using AND mode, three formulas are available for combining scores:

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                     AND COMBINATION FORMULAS                                │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                             │
│  Example: Paper scores for 3 queries = [0.85, 0.72, 0.68]                   │
│                                                                             │
│  ┌───────────────────────────────────────────────────────────────────────┐ │
│  │ MINIMUM (default)                                                     │ │
│  │ Formula: min(scores)                                                  │ │
│  │ Result:  min(0.85, 0.72, 0.68) = 0.68                                 │ │
│  │                                                                       │ │
│  │ Behavior: Score limited by weakest query match                        │ │
│  │ Use when: You want strict intersection - paper must be                │ │
│  │           strongly relevant to ALL queries                            │ │
│  └───────────────────────────────────────────────────────────────────────┘ │
│                                                                             │
│  ┌───────────────────────────────────────────────────────────────────────┐ │
│  │ PRODUCT (geometric mean)                                              │ │
│  │ Formula: (∏ scores)^(1/n) = nth root of product                       │ │
│  │ Result:  (0.85 × 0.72 × 0.68)^(1/3) = 0.746                           │ │
│  │                                                                       │ │
│  │ Behavior: Penalizes if ANY query is weak, but less harsh than min     │ │
│  │ Use when: You want balanced relevance across all queries              │ │
│  └───────────────────────────────────────────────────────────────────────┘ │
│                                                                             │
│  ┌───────────────────────────────────────────────────────────────────────┐ │
│  │ AVERAGE (arithmetic mean)                                             │ │
│  │ Formula: Σ scores / n                                                 │ │
│  │ Result:  (0.85 + 0.72 + 0.68) / 3 = 0.75                              │ │
│  │                                                                       │ │
│  │ Behavior: Most lenient - one strong match can compensate for weak     │ │
│  │ Use when: You want papers that are good overall, even if              │ │
│  │           one query matches less strongly                             │ │
│  └───────────────────────────────────────────────────────────────────────┘ │
│                                                                             │
│  COMPARISON:                                                                │
│  ┌────────────┬────────────┬────────────┬─────────────────────────────┐   │
│  │ Formula    │ Result     │ Strictness │ Ranking Impact              │   │
│  ├────────────┼────────────┼────────────┼─────────────────────────────┤   │
│  │ Minimum    │ 0.68       │ Strictest  │ Rewards consistent matches  │   │
│  │ Product    │ 0.746      │ Moderate   │ Balanced consideration      │   │
│  │ Average    │ 0.75       │ Lenient    │ Favors strong single match  │   │
│  └────────────┴────────────┴────────────┴─────────────────────────────┘   │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

### Implementation Details

```typescript
const { results } = await Zotero.ZotSeek.api.searchQueries(
  ['soil erosion', 'river banks'],
  { mode: 'hybrid', operator: 'and', andFormula: 'min', finalTopK: 20 }
);
// Each result has a combined score and the per-query scores in queryScores.
```

### Display Format

The Match column shows combined score plus per-query breakdown:

```
73% (85|72|68)
 │    └──┴──┴── Individual query scores (Q1|Q2|Q3)
 └───────────── Combined score using selected formula
```

This helps users understand which queries matched strongly and which were weaker.

---

## Semantic Search Pipeline

### Embedding Generation

```
┌─────────────────────────────────────────────────────────────────────┐
│                     EMBEDDING PIPELINE                               │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  INPUT TEXT                           EMBEDDING VECTOR               │
│  ┌─────────────────────────┐         ┌─────────────────────┐        │
│  │ "Machine learning for   │         │ [0.023, -0.045,     │        │
│  │  medical diagnosis      │   →     │  0.012, 0.089,      │        │
│  │  using deep neural      │         │  -0.034, 0.056,     │        │
│  │  networks..."           │         │  ... 768 values]    │        │
│  └─────────────────────────┘         └─────────────────────┘        │
│                                                                      │
│  MODEL: nomic-embed-text-v1.5                                       │
│  ├── Context: 8192 tokens                                           │
│  ├── Dimensions: 768                                                │
│  ├── Size: 131MB (quantized)                                        │
│  └── Quality: Outperforms OpenAI text-embedding-3-small             │
│                                                                      │
│  INSTRUCTION PREFIXES (improve retrieval quality):                   │
│  ├── Documents: "search_document: <text>"                           │
│  └── Queries:   "search_query: <text>"                              │
│                                                                      │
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

Embedding time scales **O(n²)** with sequence length due to transformer attention. Chunk size directly impacts both indexing speed and search quality:

| Chunk Size | Speed | Precision | Recall | Best For |
|------------|-------|-----------|--------|----------|
| **500-800 tokens** | Very fast (~0.3-0.5s/chunk) | High | Lower | Finding specific claims, methods, passages |
| **2000 tokens** | Moderate (~3s/chunk) | Balanced | Balanced | General use (default) |
| **4000+ tokens** | Slow (~10s+/chunk) | Lower | Higher | Finding papers about broad topics |
| **7000 tokens** | Very slow (~45s/chunk) | Low | High | Not recommended |

**Precision vs Recall:**
- **Smaller chunks** = more precise matches to specific passages, but may miss broader context
- **Larger chunks** = captures more context, but similarity scores get "diluted" by surrounding text

### Default maxTokens

Startup, the settings pane and the chunker share defaults of **2000 tokens** per chunk and **100 chunks** per paper. The worker also enforces its character limit.

### Paragraph-Based Chunking

The `maxTokens` setting is a **ceiling, not a target**. The chunker:

1. Splits text at paragraph boundaries (`\n\n`)
2. Accumulates paragraphs into a chunk
3. Flushes when adding another paragraph would exceed `maxTokens`
4. **Never splits a paragraph across chunks**

```
Example with maxTokens=800:

Paragraph 1: 200 tokens  ─┐
Paragraph 2: 350 tokens   ├─► Chunk 1 (550 tokens)
                         ─┘
Paragraph 3: 400 tokens  ─┐
                          ├─► Chunk 2 (400 tokens) ← under limit, that's OK
                         ─┘
Paragraph 4: 900 tokens  ─┐
                          ├─► Chunk 3 (900 tokens) ← exceeds limit, but kept whole
                         ─┘
```

A chunk might be 400 tokens if that's where the paragraph ends naturally. Paragraphs larger than `maxTokens` are split at sentence boundaries into multiple chunks, preserving all content with correct page location data.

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

The column reads these values from `item_models` for the active model. See [Indexing Status Column](USER_GUIDE.md#indexing-status-column) for the glyphs.

To include more passages, raise **Max chunks per paper** and run **Verify and Repair Index**. Abstract mode reads title and abstract, plus child notes if enabled. A matching exclusion tag skips the whole item during indexing and leaves previously stored passages intact.

### Token Estimation

Tokens are estimated at ~1.3 tokens per whitespace-separated word, plus one token per CJK character:

```
1000 words ≈ 1300 tokens ≈ 6000 characters
1000 Chinese characters ≈ 1000 tokens
```

Chinese and Japanese prose has no spaces between words, so the word count alone put a 1,500-character Chinese paragraph at 2 tokens. That estimate feeds the minimum-paragraph gate (15 tokens), the `maxTokens` ceiling and the sentence-level split, so such paragraphs were dropped from the index entirely (issue #60). One token per character is exact for WordPiece tokenizers (nomic), which split every CJK character, and conservative for SentencePiece ones (bge-m3, e5), which merge some pairs. Sentence splitting recognises `。！？` alongside `.!?`.

| maxTokens | Approximate Size |
|-----------|------------------|
| 500 | ~385 words, ~1500 chars |
| 800 | ~615 words, ~2400 chars |
| 2000 | ~1540 words, ~6000 chars |

### Chunk Overlap

Currently, there is **no overlap** between chunks. Each paragraph belongs to exactly one chunk.

The paper title is prepended to each chunk for embedding context, but this is for retrieval quality, not overlap.

**Why no overlap?**
- Keeps index size predictable
- Paragraphs are natural semantic boundaries in academic writing
- Avoids duplicate matches for the same content

Overlap is common in RAG systems (e.g., LangChain defaults to ~200 token overlap) and could be added as a future enhancement for cases where important information spans paragraph boundaries.

### Note Text Chunking

Child notes are a separate text source (`note`, issue #50), gated by `zotseek.indexNotes` (default `false`) and applied in both indexing modes. When enabled, `collectNoteChunks()` (`src/core/text-extractor.ts`) reads every child note via `item.getNotes()`, converts each note's HTML body to plain text with `noteHtmlToText()` (`src/utils/note-text.ts`), and chunks **each note separately**:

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
Chunk[] with type: 'note' and noteKey  ─►  appended to the item's other chunks
                                            BEFORE the content hash is computed
```

One note per chunking call, rather than one call over the joined text, for two reasons. The separator between two notes would be `"\n\n"`, which is exactly what the chunker splits paragraphs on, so short notes collapsed into a single chunk and a single vector: an item with three notes totalling 21,000 characters produced one chunk under `maxTokens: 8000`, too diluted to match a query aimed at any one of them. And embedding reuse keys off chunk text, so editing one note changed the joined text and forced every note chunk to be re-embedded — the exact case reuse was built for.

Because note chunks are appended before `hashContent()` runs, editing a note's text changes the item's content hash exactly like editing the PDF would, which is what makes silent re-indexing pick up note edits.

The notes share a separate per-item budget. `chunkNotesEx()` splits each passage at the worker's 8,000 UTF-16 unit limit before applying the budget. The worker rejects oversized document input. Query shortening remains independent. A note suffix omitted by the budget sets the partial-coverage flag.

Note chunks carry **no location data**. `pageNumber`, `paragraphIndex`, `startChar` and `endChar` are cleared by `chunkNoteText()`: the shared splitter estimates a page number from character offset, which is meaningful for PDF text and fiction for a note (it would climb one "page" per ~3000 characters of note text). Those fields are persisted and consumed — the Location column in the results table, opening a hit at a page in the PDF reader, and the MCP payload — so a note hit shows an empty Location and never opens the PDF at a page.

A note chunk can carry the child note’s stable eight-character `noteKey`. Activating the row selects that note only while it belongs to the indexed paper in the same library. If the key is absent or stale, ZotSeek selects the paper.

`noteHtmlToText()` strips `<script>`/`<style>` blocks and `<img>` tags entirely — every embedding model ZotSeek ships is text-only, so an image contributes nothing, but the text around it is preserved. Entities (`&amp;`, `&lt;`, ...) are unescaped only after tags are stripped, so an escaped `&lt;p&gt;` in a note's body is never mistaken for real markup.

### Note Backfill for Already-Indexed Items

Switching `zotseek.indexNotes` on changes nothing about a library that is already indexed. Bulk indexing decides what to skip by **presence**, not by content: `indexItems()` drops any item `isIndexedByIdentity()` reports as indexed under the active model, whatever its content hash now says. The items whose notes are missing from the index are therefore exactly the ones every bulk path refuses to touch, and the only other trigger (a note edit, through the auto-index path) reaches one item at a time.

"Add Note Text to Index" (`onBackfillNotes()` in `src/index.ts`) closes that gap by feeding those items back through the ordinary bulk pipeline:

```
onBackfillNotes()
        │
        ├── zotseek.indexNotes off ──► refuse and say so (nothing to add)
        │
        ▼
libraryIds from zotseek.indexScope        'user' → [userLibraryID]
        │                                 'all'  → every user/group library
        ▼
collectNoteBackfillItems()  (src/utils/note-backfill.ts)
        │   per item, cheapest rule first:
        │     regular item, not trashed, not exclusion-tagged
        │     has >= 1 child note that is not in the trash
        │     ALREADY indexed under the active model  ◄── one DB query,
        │                                                 reached only by
        │                                                 items with notes
        ▼
indexItems(candidates, { type: 'notes-backfill', libraryIds })
```

`notes-backfill` is a `BulkScope` variant alongside `library` and `collections`, which buys the whole bulk apparatus unchanged: checkpoint batching, the progress window with pause and cancel, and the persisted resume marker that offers to finish an interrupted run at the next startup. Two behaviours key off that variant, and off nothing else, so no other path can reach them:

| Behaviour | Ordinary bulk run | Notes backfill |
|-----------|-------------------|----------------|
| Selection | New or changed items | Indexed items with notes |
| Vector reuse | Checkpoints containing updates | All checkpoints |
| Replacement guards | Changed items | All items |

The reuse switch is what makes backfilling a whole library affordable. A candidate's document chunks come back from extraction byte-identical, so `splitReusable()` matches them against the stored embeddings by chunk text and only the note chunks reach the model. Extraction itself is not saved: in Full Document mode each candidate PDF is read again, which is also what lets the unchanged-content guard detect items whose notes are already indexed.

`filterReindexTargets()` matters more here than anywhere else. A backfill candidate is by definition already indexed and about to have its chunks **replaced**, which is precisely the exposure the guard was written for: an item whose PDF has become unreachable would otherwise have its full text replaced by a summary chunk plus its notes, permanently and without a visible symptom, because `item_models` survives and every bulk path skips the item afterwards. The guard's own `alreadyIndexed` test is satisfied by every candidate, so it fires exactly where it should.

Two consequences worth knowing:

- **Re-running the backfill is safe but not free.** Items whose notes are already indexed come back with an unchanged content hash and are dropped before embedding or writing, but they are still extracted first.
- **Resuming an interrupted backfill re-lists items the run had already reached.** The resume path rebuilds candidates from the same selection, and "already backfilled" is not one of its rules, so those items pay for a second extraction and are then dropped by the same unchanged-hash guard. Nothing is re-embedded or re-written.

### Partial Writes: Failed Chunks Never Count as Indexed

Until 1.23.0 an item with a chunk that failed to embed was written with the chunks that did embed and an `item_models` row carrying the content hash of the **full** extracted text (#53). Every later run then skipped it: bulk indexing because the item was present, auto-index because the hash matched. The missing passages were never retried and nothing showed it.

All indexing modes use `writeIndexBatch()` and `planBatchWrites()`. A local embedding failure after retry marks the affected item. A failed server request aborts the batch. The table shows how the engine handles individual failed chunks.

| Item | Chunks written | `item_models` row |
|------|----------------|-------------------|
| No failed chunk | all | written |
| Failed chunk, first time under this model | the ones that embedded, replacing any from an earlier attempt | **none**: the item still counts as not indexed, so the next run retries it |
| Failed chunk, already indexed under this model | **none**: its old chunks stay | **unchanged**: the old hash makes the next edit or repair retry it |

The last row means a failed re-index never leaves an item worse than it was before the run. `putBatch(…, { skipItemModelsFor })` is the store side: those items get their chunks without an `item_models` upsert.

A first full-text read with failed PDF pages uses the same partial-write rule. A readable summary, notes and verified pages can be searched immediately. If the file and cache are both unavailable, a summary alone can be pending. Update and repair check active-model passages even when there is no coverage row. Completed abstract-only and image-only entries retain their original scope. Older complete summary-only entries cannot establish whether a PDF was originally missing.

### Index Repair (Verify and Repair Index)

The repair pass checks for partial writes (#53), missing note links (#52),
outdated reference filtering (#68) and missing or changed PDF locations.
The item hash includes the text, PDF key and physical page when known.
Embedding reuse compares text alone, so restoring a source link can reuse
the existing vector.

```
runIndexRepair(context, invalidate)          (src/core/index-repair.ts)
        │   stops at once, and between items, if getActiveModelId() !== modelId
        ▼
listIndexedIdentities(modelId, true)               coverage or passages for this model,
        │                                          any library, whatever indexScope says now
        ▼
per item:
  missing / trashed ─────────────────────────────► skipped, counted
  getItemChunkProfile()  hash, chunk count by text_source, note chunks without note_key
        │
        ├── full mode, required document unavailable ──► kept as is
        │
        ▼
  extract the way it was indexed:
    mode  = 'full' for document chunks
            'abstract' for completed items with just a summary or notes
            a partial summary with an attached PDF stays pending in abstract mode
            and can retry the PDF when full mode is enabled
    notes = skip notes if there are no stored note passages
            with note indexing on, read the current child notes
            with note indexing off, keep stored passages for surviving keys
    chunk size and cap from the current preferences
        │
        ├── full mode, PDF still unreadable ──────────────► keep existing passages
        │
        ▼
  repairReasons(profile, extracted)
        ├── []  ───────────────────────────────────► untouched: no write, no indexed_at bump
        └── content-changed | chunk-count-differs | note-links-missing
                │
                ▼
        embedChunksWithReuse → buildBatchWrite → putBatch(replaceItems)
```

For a verified PDF, repair checks the source identified by the stored page passages. An offline supplement cannot block repair of a readable article. For full-text items without a verified PDF key, `keepExistingWhenFileMissing()` checks all PDF and snapshot files before extraction. Zotero can return cached text even when the file is absent.

Auto-index batches that arrive while the pass (or any other run) holds the indexer are not dropped: `indexItemsSilent()` adds them to a deferred set, and the `finally` of every run hands them back to auto-indexing once the indexer is free.

Repair preserves each paper’s indexed mode. Switching to Abstract therefore leaves a previously indexed PDF intact. Use the notes backfill to add notes to papers that have no note passages.

With `indexNotes` off, Repair, Update and automatic indexing preserve the saved text for each surviving child-note key. An edited note keeps its old indexed text. New keys contribute no text. The extractor checks child identities without reading their bodies and removes passages only for confirmed deletions. If the identities cannot be resolved reliably, the write is deferred. This also applies when a note notification was queued while the option was on and processed after it was turned off.

Delivery: a `BulkScope` variant `{ type: 'repair'; modelId }` is persisted for runs of 25 items or more, so a crash offers to resume (the resumed run re-checks every item; unchanged ones cost an extraction and no write). Two prefs, `zotseek.repair.done` and `zotseek.repair.offered`, hold JSON maps `modelId → REPAIR_VERSION`. After startup, once crash resume has settled, `maybeOfferRepair()` asks once per model; a model with nothing indexed is marked done without asking, and so is a model that `reindexForActiveModel` built from nothing. A completed pass records `done`; a cancelled one does not. Bumping `REPAIR_VERSION` offers the pass again to everyone.

**Cost, measured.** On 2026-12-01 the pass ran over the maintainer's library: 2,601 items under `nomic-embed-text-v1.5`, 2,041 of them in Full Document mode, indexed with 1.22.x. It took 6,222 s (1 h 44 min) on a 14-thread Apple Silicon Mac.

| | Result |
|---|---|
| Items checked | 2,598 (3 deleted since indexing) |
| Repaired | 2,150: content changed 2,018, chunk count differs 1,825, note links missing 289 (an item can have several reasons) |
| Untouched | 448 |
| Passages embedded / reused | 23,305 / 124,755 |
| Note chunks without `note_key` | 289 before, 0 after |
| Chunks under the model | 146,793 before, 149,904 after |
| Kept (PDF unreachable), unreadable, to retry | 0, 0, 0 |

The design expected 15 to 60 minutes, with re-extraction (about 0.3 s per PDF of up to 40 pages) as the main cost. The pass took about 3 s per Full Document item, so the rest goes to re-embedding and writing. Chunks pack paragraphs up to `maxTokens`, so a paragraph the #68 chunker keeps or drops moves the boundary of every later chunk of the item, and reuse matches stored chunks by exact text: a chunk whose boundaries moved is embedded again even when most of its text is unchanged. `estimateRepairMinutes()` uses 3 s per Full Document item and 0.2 s per other item, and the dialogs say a slower computer takes longer. A chunker whose boundaries did not cascade would make future extractor fixes much cheaper to deliver.

---

## Section-Aware Chunking

### Academic Paper Structure

Unlike generic chunkers that split at arbitrary character boundaries, our chunker respects academic paper structure:

```
┌─────────────────────────────────────────────────────────────────────┐
│                    SECTION-AWARE CHUNKING                            │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  INPUT: Full PDF Text                                               │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │ Title: Deep Learning for Medical Diagnosis                   │   │
│  │                                                              │   │
│  │ Abstract: We propose a novel approach to medical...          │   │
│  │                                                              │   │
│  │ 1. Introduction                                              │   │
│  │ Machine learning has revolutionized healthcare...            │   │
│  │                                                              │   │
│  │ 2. Related Work                                              │   │
│  │ Prior studies by Smith et al. (2020) showed...              │   │
│  │                                                              │   │
│  │ 3. Methods                                                   │   │
│  │ We collected data from 500 patients...                       │   │
│  │                                                              │   │
│  │ 4. Results                                                   │   │
│  │ Our analysis shows 95% accuracy...                          │   │
│  │                                                              │   │
│  │ 5. Discussion                                                │   │
│  │ These findings suggest that AI can assist...                │   │
│  │                                                              │   │
│  │ 6. Conclusion                                                │   │
│  │ In summary, we demonstrated...                              │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                              │                                       │
│                              ▼                                       │
│  OUTPUT: Semantic Chunks                                            │
│  ┌──────────────────────────────────────────────────────────────┐  │
│  │                                                              │  │
│  │  CHUNK 1: summary                                            │  │
│  │  ├── Title + Abstract                                        │  │
│  │  └── "What is this paper about?"                             │  │
│  │                                                              │  │
│  │  CHUNK 2-3: methods                                          │  │
│  │  ├── Introduction + Related Work + Methods                   │  │
│  │  └── "How did they do it?"                                   │  │
│  │                                                              │  │
│  │  CHUNK 4-5: findings                                         │  │
│  │  ├── Results + Discussion + Conclusion                       │  │
│  │  └── "What did they find?"                                   │  │
│  │                                                              │  │
│  └──────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  SECTION PATTERNS DETECTED:                                         │
│  ├── Methods-like: Introduction, Background, Literature Review,     │
│  │                 Methods, Methodology, Materials, Data Collection │
│  │                                                                  │
│  └── Findings-like: Results, Findings, Evaluation, Discussion,     │
│                     Conclusions, Implications, Limitations         │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

### Chunk Types and Display

| Chunk Type | Contains | Source Display | Purpose |
|------------|----------|----------------|---------|
| `summary` | Title + Abstract | "Abstract" | What is this paper about? |
| `methods` | Intro, Background, Methods | "Methods" | How did they do it? |
| `findings` | Results, Discussion, Conclusions | "Results" | What did they find? |
| `content` | Fallback (no sections detected) | "Content" | Generic content |
| `note` | Child note text (opt-in) | "Note" | What did the reader annotate? |

### Fallback Behavior

When a PDF doesn't have recognizable section headers (e.g., book chapters, reports, non-standard formats):

1. **Section detection fails** - No "Results", "Methods", etc. found
2. **Fallback triggered** - Entire text split at paragraph boundaries
3. **Chunks labeled `content`** - Displays as "Content" in Source column

| Document Type | Chunks Created | Source Column Shows |
|---------------|----------------|---------------------|
| Standard academic paper | summary + methods + findings | Abstract, Methods, Results |
| Book chapter / Report | summary + content chunks | Abstract, Content, Content... |
| Abstract-only mode | summary only | Abstract |
| No PDF, no abstract | title only | Abstract |

The search still works perfectly with `content` chunks - you just won't know which *part* of the document matched.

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

### Performance-Optimized Chunking

See [Chunking Strategy](#chunking-strategy) for detailed trade-offs. Summary:

| Chunk Size | Time per Chunk | Notes |
|------------|----------------|-------|
| 7000 tokens | ~45 seconds | Too slow for practical use |
| 2000 tokens | ~3 seconds | **Default** |
| 800 tokens | ~0.5 seconds | Higher precision, finds specific passages |
| 500 tokens | ~0.3 seconds | Fastest, highest precision |

**Default settings:**
- `maxTokens`: 2000 — tuned for Firefox 140+ WASM
- `maxChunksPerPaper`: 100 — covers most full papers
- Paragraph-aware splitting (never splits mid-paragraph)

---

## Performance Optimizations

### Embedding Cache

The main store owns one cache and one pending load. All interfaces use
`getAllCached(libraryId, modelId, generation)` with the active model. The no-argument
form is reserved for diagnostics that need every model. An unresolved
library ID returns no candidates. A cold library request restricts the
SQL query, while a warm model-wide cache can serve any library by filtering.

Compatible callers share a load. An incompatible request waits, rechecks
its scope and releases the previous cache before loading another partition.
A successful empty index can be cached. Index writes and database
reattachment advance a shared generation. Each writer announces its batch
before entering SQLite. Zotero uses a shared connection, so another reader
could otherwise see changes before commit. Both commit and rollback
invalidate the cache before waking readers.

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
The cache design uses the model, library and generation checks discussed in
[project 11, issue 34](https://github.com/teav-lagrange/ZotSeek-Supervision/issues/34#issuecomment-8133103660).
These changes keep the existing SQLite schema and stored vectors.

### Embedding Reuse on Re-Index

Re-indexing an item used to re-embed every one of its chunks, which is fine when a new paper arrives but wasteful once a note edit (or any other silent re-index) touches one paragraph of a long item. `splitReusable()` (`src/core/embedding-reuse.ts`) keys reuse by **chunk text**, not chunk position, so inserting, deleting or reordering chunks — exactly what happens when a note grows or a paragraph is edited — does not invalidate the chunks that did not change:

```
Re-index triggered (note edit, silent re-index, ...)
        │
        ▼
Extract + chunk item  ──►  new chunk texts, per item
        │
        ▼
getChunkTextEmbeddings(libraryKey, itemKey, activeModelId)
        │   one streamed, two-column read per item
        │   chunk text → stored embedding, for the ACTIVE model only
        ▼
splitReusable(candidates, stored, activeModelId)
        │
        ├── stored.modelId !== activeModelId ──► ALL chunks to embed (clean miss;
        │                                          never reuse vectors from another
        │                                          embedding space)
        │
        ├── chunk text matches a stored embedding ──► reused (no embedding call)
        │
        └── chunk text is new/changed ──► sent to embedChunks()
        │
        ▼
putBatch(merged, { replaceItems: true })
        │   one transaction: delete the item's chunks for the active model,
        ▼   then write the merged (reused + newly embedded) set
committed, or nothing happened at all
```

Clearing the item's existing chunks for the active model before writing the merged set (rather than upserting in place) matters once note edits can shrink an item's chunk count: without it, an item whose note got shorter would keep orphaned chunks at the old, now-unused higher indices.

The delete lives **inside** `putBatch`'s transaction rather than in the caller, because this path now replaces chunks instead of only adding them, and it runs unattended. A caller-side delete leaves a window in which the old chunks are gone and the new ones are not yet written; a crash, a quit, a dropped database ATTACH or a throwing insert in that window would destroy the chunks of every item in the batch. `item_models` is deliberately never deleted — the same transaction re-upserts it — so an aborted transaction leaves the item exactly as it was.

The shared indexing engine protects previously indexed items during automatic updates, manual updates and notes backfill.

| Condition | Why |
|-----------|-----|
| The content hash for the active model is unchanged | The write would produce byte-identical chunks. Most note notifications land here, because Zotero fires `modify` on saves that do not change a note's text. |
| Full mode produced no document body (`methods`/`findings`/`content`) although the item has a PDF attachment | The PDF is unreachable (linked file on an unmounted volume, download-as-needed) or extraction failed. Writing would replace a fully indexed paper with a single summary chunk — invisible damage, since `item_models` survives, the status column still shows a full tick, and every bulk path skips the item afterwards. |

First-time coverage can write a summary for a scanned PDF. Manual refreshes preserve stored body rows in abstract mode. For existing coverage, failure to obtain PDF text in full mode takes precedence over a matching summary hash. Automatic and bulk updates report a warning, preserve existing passages and allow a retry.

### Performance Benchmarks

These historical ZotSeek measurements predate ZotSeek-Core. They illustrate how library size and cache state affect timing. No equivalent measurements have been recorded here for this alpha.

The first sample used a MacBook Pro M3.

| Operation | Time |
|-----------|------|
| Model loading | ~1.5 seconds |
| Index 1 chunk | ~3 seconds |
| Index 10 papers (40 chunks) | ~2 minutes |
| First search | ~200ms on a small library (see [Embedding Cache](#embedding-cache) for a large one) |
| Subsequent searches | <50ms |
| Hybrid search | ~150ms |

A second sample used an Apple Silicon Mac with 2,601 papers and about 150,000 passages. Loading the index took 1.0 s. The first search after launching Zotero took 1.5 s, and subsequent searches took 0.13–0.14 s. Peak memory during the first search rose 1.6 GB above idle, including the model.

---

## Embedding Model Registry

### Curated Model Set

ZotSeek uses a single source of truth — `src/core/model-registry.ts` — that defines each selectable model:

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

Every embedding chunk in the database carries a `model_id` column. At query time:

```
Active model: "multilingual-e5-base"
                        │
                        ▼
         Filter chunks WHERE model_id = "multilingual-e5-base"
                        │
                        ▼
         Cosine similarity computed only within this partition
```

Embeddings from different models live side-by-side in the `chunks` table but are never compared against each other. Switching the active model in preferences changes which partition the next search reads from — without deleting or invalidating the other partitions.

### Switching Models

When the user changes the active model (`zotseek.embeddingModel` pref), the workflow is:

```
1. Persist new model_id via setActiveModelId()
2. Reload EmbeddingPipeline (re-reads getActiveModel() on next init)
3. Check item_models for items not yet covered by the new model
4. Offer background re-index for uncovered items
   ├── Items already indexed with the new model → instant, no re-work
   └── Items not yet indexed → queued for background embedding
5. Search immediately uses the new model's partition
   └── Results show only items indexed with the new model
```

Switching back to a previously indexed model reloads its stored partition without re-indexing.

### Model-Aware Indexing and find_similar

Manual updates compare the active model's summary and note text in groups
of 200 identities. Only new or changed papers reach extraction and embedding.
A resumed run repeats the comparison without clearing the index. Scoped jobs
share one preference. They can clear only the matching marker, including when
fewer than 25 items remain. Interrupted jobs keep the marker for a retry.

Zotero loads item data for each requested library before the engine checks tags
or reads fields. Semantic and similar searches load metadata for the libraries
represented in their top results. Concurrent loads share a promise.

`getItemChunksByIdentity()` retrieves all passages for the source paper and
active model in one ordered statement. Similar Documents scores them against
candidates from the same model partition, including single-passage sources.

Three model-aware triggers can re-index the library, all preserving embeddings from other models:
1. The prompt shown immediately after switching to a new model.
2. The **Index remaining N** button on the coverage line in Settings (shows count of items lacking coverage for the active model).
3. The toolbar / right-click **Index Library** action.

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

ZotSeek stores embeddings in a separate SQLite database (`zotseek-core.sqlite`) attached to Zotero's main connection. The schema is normalized into three tables:

- **`items`** — one row per indexed paper, keyed by an internal autoincrement `item_pk`, with its stable identity (`library_key`, `item_key`) and metadata (title, abstract).
- **`chunks`** — one row per embedding chunk per model, referencing `item_pk`, with the chunk text, source label, base64-encoded Float32 embedding, location metadata (page, paragraph, char offsets, bbox) and optional source keys (`note_key` or `attachment_key`).
- **`item_models`** — one row per (item, model), holding that pairing's indexing status: timestamp, content hash, and truncation/coverage fields (`was_truncated`, `pages_indexed`, `pages_total`).

See [Per-Model Embeddings](#per-model-embeddings) for the status fields used by each model.

### Stable Identity

ZotSeek identifies indexed items using a stable `(library_key, item_key)` pair, decoupled from Zotero's mutable local IDs:

- `library_key`: `'user'` for the user library, or `'group:<groupID>'` where `<groupID>` is the server-assigned Zotero group ID.
- `item_key`: Zotero's 8-character `Item.key`, generated once at item creation and propagated by sync.

Both identifiers are stable across all machines syncing the same library, and survive Zotero reinstalls, profile rebuilds, and database moves. The `items` table uses an internal autoincrement `item_pk` as the primary key referenced by `chunks`. Local `Zotero.Item.id` values are resolved at runtime via `identity-resolver.ts` and never stored.


### Per-Model Embeddings

The v33 index holds embeddings from multiple models simultaneously.

**`chunks` table** — primary key `(item_pk, chunk_index, model_id)`. A given paragraph can have one row per model, each with its own embedding vector. The search engine filters by the active `model_id` before computing cosine similarity, so results are always within a single model's embedding space.

**`item_models` table** — records per-(item, model) indexing status:
- `item_pk` (FK to `items`), `model_id` (composite PK together)
- `indexed_at`, `content_hash`, `was_truncated`, `pages_indexed`, `pages_total`

A paper may be fully indexed under one model and truncated under another. Read its status for the active model.

### Note Identity

`chunks.note_key` holds the stable Zotero key of the child note that supplied a note passage. It is `NULL` for other sources. At click time the plugin resolves the key in the parent item's library. Local IDs can differ between machines.

### PDF Sources

`chunks.attachment_key` holds the Zotero key of the PDF that supplied a physical page.
Initial Full Document extraction uses the first PDF with readable page text.
Empty pages keep their place in the numbering. A summary has no page. Cached
text can supply estimated positions on the first pass. These passages have no
PDF key.

On refresh, the active model's body passages identify the source by attachment
key and physical page. As long as that child belongs to the paper, only that
PDF can refresh the text. An unreadable file, missing page count or failed page
read defers the write. A complete text cache cannot verify page links. Removing
the source releases the selection, even if another PDF remains attached.
If that file is offline, the writer drops stale links and leaves the content
digest pending so a later full Update can retry.

The writer, cache and search results keep each page with its source. A change of
PDF key or physical page changes the item hash. Unchanged text can reuse its
embedding. Abstract-mode updates preserve the stored document and its locations.

The dialog, REST and MCP resolve the attachment in the paper’s library and check
the parent before offering a reader target. A missing or stale key leaves the
paper as the target. An annotation uses its own attachment and annotation keys.

Migration appends any missing `note_key` and `attachment_key` columns and records
the version in one transaction. Existing rows keep null for unknown sources.
**Verify and Repair Index** can recover PDF keys by reading local pages again
for the active model.

---

## Query Analysis

The plugin automatically adjusts semantic vs keyword weights based on query characteristics:

```
┌─────────────────────────────────────────────────────────────────────┐
│                      QUERY ANALYSIS                                  │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  KEYWORD BOOSTERS (favor exact matching):                           │
│  ┌────────────────────────────────────────────────────────────────┐│
│  │ Pattern              │ Example              │ Boost            ││
│  ├──────────────────────┼──────────────────────┼──────────────────┤│
│  │ Year present         │ "Smith 2023"         │ +15% keyword     ││
│  │ Author pattern       │ "Jones et al."       │ +20% keyword     ││
│  │ Acronym              │ "RLHF models"        │ +10% keyword     ││
│  │ Quoted phrase        │ "machine learning"   │ +15% keyword     ││
│  │ Special characters   │ "p < 0.05"           │ +10% keyword     ││
│  └────────────────────────────────────────────────────────────────┘│
│                                                                      │
│  SEMANTIC BOOSTERS (favor meaning matching):                        │
│  ┌────────────────────────────────────────────────────────────────┐│
│  │ Pattern              │ Example                      │ Boost    ││
│  ├──────────────────────┼──────────────────────────────┼──────────┤│
│  │ Question format      │ "how does AI affect..."      │ +15% sem ││
│  │ Conceptual (4+ words)│ "trust in automated systems" │ +10% sem ││
│  └────────────────────────────────────────────────────────────────┘│
│                                                                      │
│  EXAMPLES:                                                          │
│  ┌────────────────────────────────────────────────────────────────┐│
│  │ Query                        │ Weight │ Reasoning              ││
│  ├──────────────────────────────┼────────┼────────────────────────┤│
│  │ "Smith 2023"                 │ 35%/65%│ Year + author pattern  ││
│  │ "how does AI affect trust"   │ 65%/35%│ Question + conceptual  ││
│  │ "machine learning"           │ 50%/50%│ Balanced query         ││
│  │ "PRISMA 2020 guidelines"     │ 25%/75%│ Acronym + year         ││
│  └────────────────────────────────────────────────────────────────┘│
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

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

Order matters at every step. The book filter cannot be a search condition,
because the match's own type is `attachment` and only the resolved paper can be
a book. Deduping has to happen before the results are capped, otherwise one
paper's attachments would fill the cap and crowd out other papers. And the cap
itself is applied only after scoring, since Zotero returns its matches in no
relevance order at all.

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
        └── annotation terms <= passage terms ──► the passage stays (a true excerpt
                                                  with a page in the document)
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
| `maxTokens` | `2000` | Max tokens per chunk |
| `maxChunksPerPaper` | `100` | Max chunks per paper |

### Chunk Size Trade-offs (Empirical Analysis)

A retrieval evaluation comparing maxTokens=512 vs maxTokens=2000 was conducted using 486 citation-pair queries across 646 papers. Citation pairs (A cites B) served as ground truth: when searching with paper A's abstract, cited paper B should appear in the top results.

**Quality results (no meaningful difference):**

| Metric | 512 tokens | 2000 tokens | Delta |
|--------|-----------|-------------|-------|
| MRR | 0.2514 | 0.2550 | -0.4% |
| Recall@10 | 0.3014 | 0.3095 | -0.8% |
| NDCG@10 | 0.2177 | 0.2236 | -0.6% |

**Indexing speed in Zotero (WASM, 50 papers):**

| | 512 tokens | 2000 tokens |
|--|-----------|-------------|
| Chunks/paper | 99.0 | 93.9 |
| Total time | 22.1 min | 23.9 min |
| Per item | 26.5s | 28.7s |

Both strategies produce similar chunk counts because most papers hit the `maxChunksPerPaper` ceiling. The per-chunk embedding time is lower for 512 tokens (~0.4s vs ~0.9s in WASM), but the higher chunk count negates the advantage.

**Conclusion:** `maxTokens` has negligible impact on both quality and speed in practice. The effective bottleneck is `maxChunksPerPaper`, not chunk granularity.

Full eval framework: `eval/` directory. Raw results: `eval/data/eval-results.json`.

---

## Summary

ZotSeek combines:

1. **Semantic Understanding** - AI embeddings capture meaning, not just keywords
2. **Keyword Precision** - Zotero's search finds exact author/year/term matches
3. **Intelligent Fusion** - RRF combines both without score normalization
4. **Section Awareness** - Chunks respect academic paper structure
5. **Performance** - Optimized chunking and caching for fast searches

This hybrid approach gives you the best of both worlds: finding conceptually related papers while still being able to search for specific authors, years, and technical terms.

