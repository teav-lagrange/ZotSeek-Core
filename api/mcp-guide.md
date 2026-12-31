# ZotSeek-Core MCP server

ZotSeek can expose your indexed library to AI agents and scripts through a local MCP server and matching REST endpoints, served on Zotero's own HTTP server.

Access is **off by default**. Zotero must be running. When enabled, local applications can read library metadata and full matching passages. Review [client access](#security) before connecting an agent.

> Looking for the in-Zotero JavaScript API for other plugins (`Zotero.ZotSeek.api`)? See [API.md](API.md).

## Setup

### 1. Enable AI Agent Access

In Zotero, open **Settings → ZotSeek → Integrations & Maintenance → AI Agent Access** and check **"Allow AI agents to search your library (local MCP server)"**. This is off by default. Toggling it takes effect immediately — no restart needed.

### 2. Check the HTTP listener

Use the port shown by ZotSeek. The examples below use Zotero’s default port, 23119. If the pane reports an unavailable port, check **Settings → Advanced**. When the HTTP server is disabled, choose **Enable and Restart**. If it is already enabled, check Zotero’s debug output for a port conflict.

Zotero 11 starts the listener according to `extensions.zotero.httpServer.enabled`. The separate library API permission (`extensions.zotero.httpServer.localAPI.enabled`) can stay off.

### 3. Connect your MCP client

The MCP endpoint is at `http://localhost:23119/zotseek/mcp` (Streamable HTTP transport, stateless). It answers JSON-RPC over `POST` with plain JSON responses and offers no server-sent event stream: a `GET` to open one, or a `DELETE` to end a session, gets `405 Method Not Allowed`, which MCP clients take as "no stream" and carry on.

For **Claude Code**, run the following command.

```bash
claude mcp add --transport http --scope user zotseek http://localhost:23119/zotseek/mcp
```

For **OpenAI Codex**, add it with (registers globally for your user):

```bash
codex mcp add zotseek --url http://localhost:23119/zotseek/mcp
```

or equivalently in `~/.codex/config.toml`:

```toml
[mcp_servers.zotseek]
url = "http://localhost:23119/zotseek/mcp"
```

The process that sends HTTP requests must be able to reach Zotero on this computer. A cloud-hosted connector resolves localhost on its own host.

{{MCP_REFERENCE}}

### Decode a search response

The [REST request](REST.md#search-the-library) `GET /zotseek/search?q=wetlands` and the [MCP search example](#search) send the same free text. Both return matching papers. Neither exports an embedding vector.

REST returns a JSON object with a `results` array. For MCP, pass the parsed JSON-RPC response from `POST /zotseek/mcp` to this function. ZotSeek puts the JSON in a text block and omits `structuredContent`.

```js
function decodeSearch(response) {
  if (response.error) throw new Error(response.error.message);
  if (response.result.isError) throw new Error(response.result.content[0].text);
  return JSON.parse(response.result.content[0].text);
}
```

With the same library and settings, `decodeSearch(response).results` gives the same rows as the REST response’s `results` array.

### Reading search results

- `source` (`"both"` | `"semantic"` | `"keyword"`) is present on `search` results only — it reports which engine found the item.
- `libraryKey` is `"user"` or `"group:<groupID>"`, or `null` for items that can no longer be resolved locally (e.g. indexed on another machine and not present in this library); a `null` `libraryKey` also means no `links` are emitted.
- `authors` and `year` depend on available Zotero metadata. `search` formats the authors as a string.
- `matchedChunk.snippet` can contain the entire indexed passage or annotation text. Treat it as library content.
- `matchedChunk` is `null` when no passage or page is available. The fields `page` and `textSource` are optional. A summary has no page. A page marked `pageIsEstimate: true` is approximate or comes from an older index with no PDF key.
- A `"note"` excerpt has no page. See [note excerpts](#note-excerpts) for examples with and without `noteKey`.
- An `"annotation"` excerpt can come from a keyword hit on a comment or highlight. It carries the annotation’s own `annotationKey` and may have a PDF page. An EPUB or snapshot annotation has no PDF page. Semantic search does not index annotations.
- `score`, `semanticScore` and `keywordScore` are rounded to three decimal places. A missing component is `null`. Zero is a measured value.

#### Ranking and similarity

In semantic mode, `score` is cosine similarity. In keyword mode it is keyword relevance (0.5 to 1). In hybrid mode, compare `score` only within the response. [Weighted reciprocal rank fusion](SEARCH_ARCHITECTURE.md#hybrid-search-with-rrf) uses one-based ranks, with zero contribution from a missing rank.

In the `wetlands` example, both engines have equal weight and `k = 60`. *River ecology* ranks first by meaning and second by keyword. Its score is `0.5/61 + 0.5/62 ≈ 0.01626`, returned as `0.016`. Even two first places give only `1/61`, so `0.03` is out of range.

`min_similarity` (REST `minSimilarity`) filters semantic retrieval only. With a cutoff of 0.3, the paper titled *Wetlands* ranks first by keyword alone. Compare the same item in two modes.

| Mode | `source` | `score` | `semanticScore` | `keywordScore` |
| --- | --- | ---: | ---: | ---: |
| `keyword` | `keyword` | 0.95 | `null` | 0.95 |
| `hybrid` | `keyword` | 0.008 | 0.238 | 0.95 |

Pure keyword search skips vector scoring. Hybrid search ranks the hit at `0.5/61`, then scores an indexed passage for display. The extra cosine leaves the rank and `source` unchanged. Without a usable vector, `semanticScore` stays `null`.

#### Note excerpts

These are two possible serializations of the first paper’s `matchedChunk`. Older passages may lack a stored key even when the note still exists.

| Stored key | REST | Decoded MCP |
| --- | --- | --- |
| Present | `{"snippet":"Wetlands support river biodiversity.","textSource":"note","noteKey":"ABCD2345"}` | `{"snippet":"Wetlands support river biodiversity.","textSource":"note","noteKey":"ABCD2345"}` |
| Absent | `{"snippet":"Wetlands support river biodiversity.","textSource":"note"}` | `{"snippet":"Wetlands support river biodiversity.","textSource":"note"}` |

Display `snippet` in both cases. Only offer a note link if you can verify that the key still identifies a live child note of this paper in the same library. For a missing or stale key, offer the parent’s `links.select` when available.

To restore missing keys in older records, enable child note indexing and run [Verify and Repair Index](USER_GUIDE.md#update-repair-or-rebuild) with the original notes available. Clients must still handle both formats.

### Similar papers

`find_similar` (REST `/zotseek/similar`) requires the source paper to be indexed with the active model. It excludes the source and returns one row per paper with a minimum cosine of 0.3. Only the result limit is configurable. The `score` is the best cosine between any source and target passage.

Authors, when available, are an array of strings. The year is optional. `matchedChunk` is `null` and the response omits `source`, `semanticScore` and `keywordScore`. Use the item selection links when available.

### Deep links

Each result carries `zotero://` deep links so an agent can cite a paper with a link that opens it directly in Zotero:

| Field | Opens | Notes |
|-------|-------|-------|
| `links.select` | The item in the Zotero main pane | Always present for a resolvable item |
| `links.openPdf` | The recorded PDF page or annotation | Only when the original target still resolves under this paper. An annotation can belong to a PDF, EPUB or snapshot. |
| `links.selectHttp` | Same as `select`, via a local http launcher | For clients that only linkify `http(s)` URLs |
| `links.openPdfHttp` | Same as `openPdf`, via a local http launcher | Present whenever `openPdf` is |

Use the returned links on the machine running Zotero. When the reader links are absent, use `links.select` or `links.selectHttp`. Never build a PDF link from a page number alone. A paper can have several attachments.

**Which form to use:** some chat clients only turn `http(s)://` URLs into clickable links and leave custom schemes like `zotero://` as plain text — and embedded webviews often block the protocol handoff even when the link is clicked. The `*Http` variants exist for those clients: they point at `GET /zotseek/open` on the local server, and since that request is answered by Zotero itself, the action happens directly inside Zotero (the item is selected, or the PDF opens at the page) — no `zotero://` handoff involved. The page that loads just confirms it. Clients that render `zotero://` links directly (Claude Code, for example) get a smoother jump with the plain `select`/`openPdf` forms.

## REST API

See the [generated HTTP reference](REST.md) for GET parameters, examples and status codes.

## Security

ZotSeek registers read-only search and status routes on Zotero’s loopback listener. It does not authenticate individual local applications. Any local process able to call those routes may obtain results. The browser-facing `/zotseek/open` route can select an item or open an attachment in Zotero.

Clients control how they store, log or forward results, including any text sent to a remote AI provider. Only enable access on a trusted machine. Turning it off removes the routes. Previously returned data remains with the client.

## See also

- [API.md](API.md) — the in-Zotero JavaScript API (`Zotero.ZotSeek.api`) for other Zotero plugins running inside Zotero.
- [SEARCH_ARCHITECTURE.md](SEARCH_ARCHITECTURE.md) — how hybrid search, RRF fusion, and chunking work.
