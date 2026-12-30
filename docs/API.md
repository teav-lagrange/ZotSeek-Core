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

// Optionally check if the pipeline is already warm
if (Zotero.ZotSeek.api.isReady()) {
  // Pipeline loaded, searches will be fast
}
```

`isReady()` returns `true` when the plugin is initialized and the active model’s embedding pipeline is loaded. The pipeline can load on first use, so you can call `search()` while `isReady()` is `false`.

## Cold start

A text query can load the active model on first use. Later queries reuse the loaded pipeline. A precomputed `queryEmbedding` skips query inference entirely.

Methods that don't need the embedding pipeline (`findSimilar`, `getStats`, `isReady`) are available immediately.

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

Use `(libraryKey, itemKey)` together to identify a paper across machines. Different libraries can share the same item key. Keep `itemPk` local to the index and numeric Zotero IDs local to the profile. Only use a positive `itemId` for a local lookup. An unresolved ID may be absent or `-1`.

The title and abstract come from item metadata and have no PDF location.
For a body passage, use `pageNumber` to navigate only when `attachmentKey` resolves
to a live PDF child of this item in the same library. The physical page starts at
1. The reader takes `pageIndex = pageNumber - 1`. A page without a key is an
estimate or an older location with unknown origin. Select the item in that case.

A `"note"` result has no page. Its optional `noteKey` identifies the child note.
Resolve it with `Zotero.Items.getByLibraryAndKey(item.libraryID, noteKey)`.
If the key is missing or the note was deleted or moved, select the parent item.

Results are ranked by similarity (descending). When `returnAllChunks` is `false` (default), MaxSim aggregation is used: each paper appears once with the score of its best-matching chunk.

### `findSimilar(itemId, options?)`

`findSimilar` resolves the source from a local Zotero item ID. With a known library and item key, call `findSimilarByIdentity(libraryKey, itemKey, options?)` directly. Both methods require usable source passages indexed with the active model. They reject the promise if the source cannot be found or has no usable vectors.

```js
const similar = await Zotero.ZotSeek.api.findSimilar(item.id, { topK: 10 });
const byKey = await Zotero.ZotSeek.api.findSimilarByIdentity("user", "ABCD2345", { topK: 10 });
```

Both methods use only `topK` (default 20), `minSimilarity` (default 0.3), `libraryId` (restricts candidates) and `excludeItemIds`. They always exclude the source and compare stored vectors directly. They ignore `queryEmbedding`, `candidateFilter` and `returnAllChunks`.

The returned `Promise<SearchResult[]>` contains one row per paper, ranked by the highest cosine similarity between any source and target passage. Rows include the target’s `textSource` and `matchedChunkIndex`. Both `search` and `findSimilar` can supply authors and year from live Zotero metadata. Similar-document rows omit `chunkText`, `chunkIndex` and passage locations. See the [REST and MCP result fields](MCP.md#result-shape) for the corresponding wire format.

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
| `cancelled` | The user stopped the run. Committed batches are retained. |
| `unchanged` | The checked inputs match the saved index. |
| `skipped` | No eligible items or usable passages remained to write. |
| `completed` | The run saved passages without reported extraction or embedding failures. |
| `partial` | Some extractions or embeddings failed. The run may have saved zero passages. |

Both `completed` and `partial` include the counts `recorded` (items), `chunks` (passages saved), `failedChunks` and `failedExtractions`. A Full Document refresh can return two additional counts with `partial`. Each appears only when nonzero and is already included in `failedExtractions`.

- `retainedPdfs` counts items whose indexed PDF could not be read in full or whose physical pages could not be verified. The previous entry stays intact even if another PDF or cached text is readable. The debug log identifies failed pages when individual page reads fail.
- `retainedSnapshots` counts items whose web snapshot was unavailable. The previous text stays searchable while the title and enabled notes can be updated. The content hash remains pending until the snapshot can be read again.

If some pages fail on the first full-text pass and others supply text, the summary and readable pages remain searchable. If neither the PDF nor its cache can supply document text, any usable summary remains searchable. Both cases return `partial`. Saved passages contribute to `chunks`. The item stays out of `recorded` and active-model coverage until a successful retry. A successfully read blank page does not count as a failure.

When no physical page yields text but Zotero's PDF cache supplies usable passages, the first pass can return `completed`. Cached passages may have estimated locations. They do not carry verified PDF page links.

Removing the source PDF from the parent allows a replacement. If the replacement is unavailable, a full update removes obsolete page links and counts a failed extraction without incrementing `retainedPdfs`.

After restoring access, call `indexItems` again with the affected items. No further edit is required.

A fatal error, including a failure to initialize or write the store, rejects the promise with the original error.

The writer commits batches of up to ten items. An update that saves no passages keeps the last writing mode and duration. Clearing the whole index removes those details. The settings pane hides them when the index is empty.

### `getStats()`

Read the index without loading the embedding pipeline. The promise rejects if the store cannot be opened or queried.

`totalPapers` counts distinct non-orphan items known to the ZotSeek index. The index can cover only part of the Zotero library. An item can remain in the index after its last model is removed. `indexedPapers` counts items with at least one stored passage across all models. `totalChunks` includes passages from all models and `avgChunksPerPaper` uses `indexedPapers` as its denominator.

`coverage.total` equals `totalPapers`. `coverage.covered` counts items that completed indexing for `activeModel`. A partially indexed item can have stored passages without contributing to that count.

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
  coverage: {                   // completed items for the active model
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

Index every item that is not yet covered by the currently active embedding model, in the background. Embeddings produced by other models are preserved. This is the same action triggered by the "Index remaining" button in Settings and by the prompt shown when you switch models.

```js
await Zotero.ZotSeek.api.reindexForActiveModel();
```

**Returns:** `Promise<void>` - resolves when the background indexing run completes.

### `compactDatabase()`

Compact the database file to reclaim unused space. Useful after large deletions or schema migrations. Cannot be called while indexing is in progress.

```js
const result = await Zotero.ZotSeek.compactDatabase();
// result: "Compacted: 1701.8 MB -> 850.9 MB (saved 850.9 MB)"
```

**Returns:** `Promise<string>` - Human-readable summary of before/after sizes.

**Throws:** If called during active indexing or if the store is not ready.

> **Note:** This method is on `Zotero.ZotSeek` (not `Zotero.ZotSeek.api`).

> **Note:** On Zotero 10 and later, compaction also runs on its own during
> Zotero's idle database maintenance, so calling this is not the only way space
> is reclaimed. The automatic pass is skipped unless at least 10 MB can be
> recovered and no indexing is in progress, and users can turn it off with the
> `zotseek.autoCompact` preference. Calling this method explicitly still works
> regardless of that setting.

### `isReady()`

Check whether the active model’s pipeline is loaded. Use `(await Zotero.ZotSeek.api.getStats()).coverage` to check how many papers that model covers.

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
