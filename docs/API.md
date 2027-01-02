# ZotSeek Plugin API

The JavaScript API at `Zotero.ZotSeek.api` runs inside Zotero. Other plugins and the Browser Toolbox console can use it to search the library.

ZotSeek stores embeddings locally in SQLite. It runs the selected model using the local ONNX runtime or a configured loopback inference server. Keyword search uses Zotero directly.

> Looking for access from *outside* Zotero (CLI scripts, AI agents, MCP clients)? See the [MCP](MCP.md) and [REST](REST.md) references generated from [OpenAPI](../api/openapi.yaml).

## Checking availability

```js
// Check if ZotSeek is installed
if (!Zotero.ZotSeek?.api) {
  throw new Error("ZotSeek plugin is not installed");
}

const pipelineReady = Zotero.ZotSeek.api.isReady();
```

`isReady()` returns `true` when the plugin and the active model’s embedding pipeline are initialized. You can call `search()` while it is `false`.

## Cold start

On first use, a semantic text search can load the ONNX model or probe the configured inference server. Later queries can reuse the pipeline. Passing a precomputed `queryEmbedding` to `search()` skips query inference.

The [passage cache](SEARCH_ARCHITECTURE.md#embedding-cache) is independent of pipeline readiness. A search may still need to load vectors for the requested library and model. `findSimilar`, `findSimilarByIdentity` and `getStats` read the index without starting the embedding pipeline.

## Methods

### Search during indexing

`searchQueries`, `search`, `findSimilar` and `findSimilarByIdentity` retry a request if an index change would mix revisions. Pass `onRetry` to receive one notification when recovery starts. Pass an `AbortSignal` as `signal` to cancel your request. Cancellation rejects with `AbortError` and leaves other readers and indexing alone.

Recovery has a two-second budget from the first conflict. If it expires, the promise rejects with `SearchBusyError`. The initial model load and inference may take longer. Handle this error separately from an empty result. These options apply to JavaScript calls only.

### `searchQueries(queries, options?)`

Use the same search modes and preferences as the ZotSeek window. This example returns up to 100 papers matching either input.

```js
const { results } = await Zotero.ZotSeek.api.searchQueries(
  ["soil erosion", "river banks"],
  { mode: "hybrid", operator: "or", minSimilarity: 0.05, finalTopK: 100 }
);
```

Choose `semantic`, `keyword` or `hybrid` mode. Set `libraryId` or `collectionId` to restrict the search. Collections include their descendants. With one input, `returnAllChunks: true` lists individual passages. Multiple inputs produce one row per item, with `combinedScore` and `queryScores`. See [combination rules](SEARCH_ARCHITECTURE.md#andor-combination).

Search failures reject the promise. A successful search with no hits returns empty `results` and `raw` arrays. Keyword mode works without an inference server.

### `search(query, options?)`

Run a semantic search over the active model’s index. All search modes and similar-document queries honour the book exclusion preference before ranking.

```js
const results = await Zotero.ZotSeek.api.search("transformer attention mechanisms", {
  topK: 20,
  minSimilarity: 0.3,
});
```

**Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `query` | `string` | *(required)* | Natural language search query |
| `options.topK` | `number` | `20` | Maximum number of results |
| `options.minSimilarity` | `number` | `0.3` | Minimum cosine similarity threshold (0–1) |
| `options.libraryId` | `number` | — | Restrict search to a specific library |
| `options.excludeItemIds` | `number[]` | — | Item IDs to exclude from results |
| `options.returnAllChunks` | `boolean` | `false` | Rank individual passages before applying `topK`. One paper may occupy several rows. |
| `options.queryEmbedding` | `Float32Array` | — | Use a precomputed, L2-normalized query vector directly. |
| `options.candidateFilter` | `(candidate) => boolean` | — | Keep a passage for scoring when this synchronous predicate returns `true`. |

If you supply `queryEmbedding`, use the active model’s query preprocessing (including any prefix) and exact output dimension. For example, the bundled Nomic model uses 768 dimensions. The engine uses the vector as supplied, without embedding `query` again or normalizing the input.

`candidateFilter` runs after item exclusions and before scoring. It receives `{ itemPk: number, itemId?: number, libraryKey: string, textSource: string }`. For example, exclude note passages while allowing the same paper to match through its other passages.

```js
const papers = await Zotero.ZotSeek.api.search("river restoration", {
  candidateFilter: passage => passage.textSource !== "note",
});
```

**Returns:** `Promise<SearchResult[]>`

```ts
interface SearchResult {
  itemPk: number;          // Surrogate key within this SQLite index
  libraryKey: string;      // "user" or "group:<groupID>"
  itemKey: string;         // Identifies the paper within that library
  itemId?: number;         // Local Zotero ID when resolved
  libraryId?: number;      // Local library ID for a scoped search
  title: string;
  similarity: number;      // 0–1 cosine similarity score
  textSource: string;      // Origin of the matching passage, e.g. "summary" or "note"
  matchedChunkIndex?: number;
  chunkText?: string;      // Matched text when available
  chunkIndex?: number;     // Present when returnAllChunks=true
  authors?: string[];
  year?: number;
  pageNumber?: number;     // 1-based, possibly estimated
  attachmentKey?: string;  // Source PDF key for a passage read page by page
  paragraphIndex?: number; // 0-based paragraph index within page
  noteKey?: string;        // Key of the child note the match came from ("note" only)
}
```

Use `(libraryKey, itemKey)` together to identify a paper across machines. Different libraries can share the same item key. Keep `itemPk` local to the index and numeric Zotero IDs local to the profile. Only use a positive `itemId` for a local lookup. Search withholds unresolved items. A subsequent request rechecks access, including for cached vectors. Older builds could return a missing ID or `-1`.

The title and abstract come from item metadata and have no PDF location.
For a body passage, use `pageNumber` to navigate only when `attachmentKey` resolves
to a live PDF child of this item in the same library. The physical page starts at
1. The reader takes `pageIndex = pageNumber - 1`. A page without a key is an
estimate or an older location with unknown origin. Select the item in that case.

A `"note"` result has no page. Keep showing `chunkText` when available.
Older passages can lack `noteKey` even if the note still exists. When present,
resolve the key with `Zotero.Items.getByLibraryAndKey(item.libraryID, noteKey)`.
Check that the result is a live child note of this item. If the key is missing
or stale, select the parent item. See [REST and MCP note excerpts](MCP.md#note-excerpts)
for the corresponding JSON and repair guidance.

Results are ranked by similarity (descending). When `returnAllChunks` is `false` (default), MaxSim aggregation is used: each paper appears once with the score of its best-matching chunk.

### `findSimilar(itemId, options?)`

`findSimilar` resolves the source from a local Zotero item ID. With a known library and item key, call `findSimilarByIdentity(libraryKey, itemKey, options?)` directly. Both methods require a source accessible in Zotero with usable passages indexed by the active model. The same access check applies to candidates before ranking. They reject the promise if the source cannot be found or has no usable vectors.

```js
const similar = await Zotero.ZotSeek.api.findSimilar(item.id, { topK: 10 });
const byKey = await Zotero.ZotSeek.api.findSimilarByIdentity("user", "ABCD2345", { topK: 10 });
```

Both methods use only `topK` (default 20), `minSimilarity` (default 0.3), `libraryId` (restricts candidates) and `excludeItemIds`. They always exclude the source and compare stored vectors directly. They ignore `queryEmbedding`, `candidateFilter` and `returnAllChunks`.

The returned `Promise<SearchResult[]>` contains one row per paper, ranked by the highest cosine similarity between any source and target passage. Rows include the target’s `textSource` and `matchedChunkIndex`. Both `search` and `findSimilar` can supply authors and year from live Zotero metadata. Similar-document rows omit `chunkText`, `chunkIndex` and passage locations. See the [REST and MCP result fields](MCP.md#similar-papers) for the corresponding wire format.

### `indexItems(items)`

Pass an array of Zotero items to the same indexing engine used by the interface. Check the returned `status` to decide whether to retry.

```js
const items = Zotero.getActiveZoteroPane().getSelectedItems();
const result = await Zotero.ZotSeek.api.indexItems(items);
if (result.status === "partial") {
  Zotero.debug(`Failed passages: ${result.failedChunks}, extraction failures: ${result.failedExtractions}`);
}
```

| Status | Meaning |
|--------|---------|
| `empty` | No items were supplied. |
| `busy` | Another job owns the writer. Retry after it finishes. |
| `cancelled` | The user stopped the run or declined a scope reduction. Committed batches are retained. |
| `unchanged` | The checked inputs match the saved index. |
| `skipped` | No eligible items or usable passages remained to write. |
| `completed` | The run recorded coverage, including a verified empty read, without reported failures. |
| `partial` | Some extractions or embeddings failed. The run may have saved zero passages. |

Both `completed` and `partial` include the counts `recorded` (successful items), `chunks` (passages inserted), `failedChunks` and `failedExtractions`. A Full Document refresh can return two additional counts with `partial`. Each appears only when nonzero and is already included in `failedExtractions`.

- `retainedPdfs` counts items whose indexed PDF could not be read in full or whose physical pages could not be verified. The previous entry stays intact even if another PDF or cached text is readable. The debug log identifies failed pages when individual page reads fail.
- `retainedSnapshots` counts items whose web snapshot was unavailable. A failed refresh retains the verified title and passages together and keeps the last successful hash.

If some pages fail on the first full-text pass and others supply text, the summary and readable pages remain searchable. If neither the PDF nor its cache can supply document text, any usable summary remains searchable. Both cases return `partial`. Saved passages contribute to `chunks`. The item stays out of `recorded` and active-model coverage until a successful retry. A successfully read blank page does not count as a failure.

When only cached PDF text is available, a first pass can make passages searchable with the correct attachment key. If the pages cannot be verified, the request remains pending. A confirmed removal drops the obsolete source’s passages even if another source is unavailable.

After restoring access, call `indexItems` again with the affected items. No further edit is required.

A fatal error, including a failure to initialize or write the store, rejects the promise with the original error.

The writer commits batches of up to ten items. An unchanged update preserves the last duration. Each model and source configuration has its own coverage. A manual request that would drop passages requires confirmation in Zotero.

#### Retry an interrupted call

`indexItems` never saves a resume scope, even for 25 or more items. The [startup prompt](USER_GUIDE.md#resume-an-interrupted-job) applies to scoped jobs started in Zotero. Keep the original item identities so you can retrieve the current items after a restart.

Check the active model and its coverage, then submit the affected items again. If you cannot tell which items remain, pass the original set. ZotSeek checks the inputs from the beginning and skips complete, unchanged items.

```js
async function retryIndexing(items, expectedModel) {
  const api = Zotero.ZotSeek.api;
  const before = await api.getStats();
  if (before.activeModel !== expectedModel) {
    throw new Error("The active model has changed");
  }
  const result = await api.indexItems(items);
  const after = await api.getStats();
  return { result, before: before.coverage, after: after.coverage };
}
```

Inspect `result.status` for this call. Coverage counts span the index, so they cannot identify the next item or confirm that every requested item was saved.

### `getStats()`

Read the index without loading the embedding pipeline. The promise rejects if the store cannot be opened or queried.

Paper, passage and coverage counts include only parents currently accessible in Zotero. While a library is loading or a key is unresolved, Settings flags the incomplete scope. Check again after loading. Leaving a group removes its items from all these counts. The index retains the rows, so `storageUsedBytes` still includes their space.

`totalPapers` counts distinct accessible items known to the ZotSeek index. The index can cover only part of the Zotero library. An item can remain in the index after its last model is removed. `indexedPapers` counts items with at least one in-scope passage across all models. `totalChunks` includes in-scope passages from all models and `avgChunksPerPaper` uses `indexedPapers` as its denominator.

`coverage.total` equals `totalPapers`. `coverage.covered` counts accessible parents satisfying the active request. A failed attempt can leave an `item_models` row, searchable passages and zero coverage. A verified empty read counts as covered while its evidence is available.

The existing REST and MCP responses still use `coverage.covered > 0` for `ready`. JavaScript `isReady()` checks the embedding pipeline. The [Zotero item counts](indexing/status.md#zotero-counts-in-alpha-10) have a separate scope and use search availability. The local statistics do not validate stored vectors.

```js
const stats = await Zotero.ZotSeek.api.getStats();
```

**Returns:** `Promise<VectorStoreStats>`

```ts
interface VectorStoreStats {
  totalPapers: number;
  indexedPapers: number;
  totalChunks: number;
  avgChunksPerPaper: number;
  modelId: string;              // active model id, e.g. "nomic-embed-text-v1.5"
  activeModel: string;          // active model id (explicit field)
  coverage: {                   // active-model markers and local identities
    covered: number;
    total: number;
  };
  lastIndexed: Date | null;
  storageUsedBytes: number;
  chunksWithLocation: number;   // Chunks that have page numbers
  locationCoveragePercent: number;
}
```

### `reindexForActiveModel()`

Fill gaps in the active model’s coverage for eligible items already known to the index. The command applies the update scope, book filter and exclusion tag. It includes stale, incomplete and uncertain requests. Other models keep their embeddings. This is the action behind **Complete the model** in Settings and the prompt when you switch models.

```js
await Zotero.ZotSeek.api.reindexForActiveModel();
```

**Returns** `Promise<void>`. The call can also return while indexing is busy or after cancellation. Recheck `(await api.getStats()).coverage` and inspect warnings. A paper with an existing marker can still need an update. Use [Update Entire Library](USER_GUIDE.md#choose-an-embedding-model) for new or edited items.

### `compactDatabase()`

Compact the database file to reclaim unused space. Useful after large deletions or schema migrations. Cannot be called while indexing is in progress.

```js
const result = await Zotero.ZotSeek.compactDatabase();
// result: "Compacted: 1701.8 MB -> 850.9 MB (saved 850.9 MB)"
```

**Returns:** `Promise<string>` - Human-readable summary of before/after sizes.

**Throws:** If called during active indexing or if the store is not ready.

> **Note:** This method is on `Zotero.ZotSeek` (not `Zotero.ZotSeek.api`).

> In Zotero 11, idle maintenance can reclaim space automatically if at least
> 10 MiB is recoverable and indexing is idle. Set `zotseek.autoCompact` to
> `false` to disable the automatic pass. You can still compact manually.

### `isReady()`

Check whether the active model’s pipeline is loaded. Use `(await Zotero.ZotSeek.api.getStats()).coverage` for the active request’s coverage in the local index.

```js
const ready = Zotero.ZotSeek.api.isReady();
```

**Returns:** `boolean`

## Example: Plugin integration

```js
async function searchWithZotSeek(query) {
  // Check if ZotSeek is installed
  if (!Zotero.ZotSeek?.api) {
    throw new Error("ZotSeek plugin is not installed");
  }

  const results = await Zotero.ZotSeek.api.search(query, {
    topK: 10,
    minSimilarity: 0.4,
  });

  return results.map(r => ({
    libraryKey: r.libraryKey,
    itemKey: r.itemKey,
    title: r.title,
    score: r.similarity,
    page: r.pageNumber,
  }));
}
```
