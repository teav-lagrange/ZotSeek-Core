# Search availability, coverage and access

[Matrix v0.8](matrix.json) · [Alpha-9 source replay](baseline.md) · [Status replay](status-replay.md) · [#223](https://github.com/teav-lagrange/ZotSeek-Core/issues/223)

## What counts

**Target decisions A6 and A7.** Fix the library, collection or selection, filters, active model and [effective request](README.md#what-a-request-covers) before counting. For a library or collection, enumerate regular parents through Zotero, including unindexed items. Deduplicate overlapping selections by `(library_key, item_key)`. Two parents with the same title remain distinct.

- `total` counts resolved parents in scope. Label any count restricted to the local index. Set `scopeComplete` to false if part of the requested population cannot be resolved.
- `searchable` counts parents with a usable passage under the same model, provenance, access and source filters as semantic search. A keyword hit alone is insufficient.
- `covered` counts current successes for this exact request, including a configured limit or verified empty read. An earlier success alone is insufficient.
- `pending` counts parents with an open incident (`needs_retry`), once regardless of failed sources. An update or an unconfirmed reduction alone contributes zero.

These counts can overlap. **`ready = searchable > 0`**. With zero resolved parents, return zero counts and false readiness. Distinguish an empty scope from an incomplete one. Keep the last pass separate. Do not compute a source completion ratio.

## One-parent comparison

The middle columns show what the [alpha-9 v33 queries](https://github.com/teav-lagrange/ZotSeek-Core/blob/v2.1.0-alpha-9/src/core/vector-store-sqlite.ts#L1750-L1799) return for the specified stored rows. A marker is an `item_models` row for the active model. The pair is `(coverage.covered, coverage.total)`. The final columns give the **target** in the order `(searchable, covered, pending)` and the resulting readiness.

| History and v33 evidence | v33 coverage | v33 REST/MCP ready | Target state | Target counts | Target ready |
| --- | --- | --- | --- | --- | --- |
| Never indexed, absent from the local index | (0, 0) | false | N0 blank | (0, 0, 0) | false |
| Total first failure, no local row | (0, 0) | false | N1 ⚠︎ | (0, 0, 1) | false |
| Required PDF unreadable, summary only, no marker (T03–T04) | (0, 1) | false | N2 ◌ | (1, 0, 1) | true |
| Only pages 1 and 3 readable, no marker (T63) | (0, 1) | false | N2 ◌ | (1, 0, 1) | true |
| Intentional Summary, another source outside the request, marker | (1, 1) | true | N3 ✓ | (1, 1, 0) | true |
| Recovered note in Summary, PDF outside the request, no marker (T45, [#220](https://github.com/teav-lagrange/ZotSeek-Core/issues/220)) | (0, 1) | false | N3 ✓ | (1, 1, 0) | true |
| Only a configured limit shortens the text, marker (T21) | (1, 1) | true | N4 ◐ | (1, 1, 0) | true |
| Entire request verified empty, marker only as a v33 comparison | (1, 1) | true | N5 blank | (0, 1, 0) | false |
| Full text adds work to a covered Summary (T35) | (1, 1) | true | N6 ↻ | (1, 0, 0) | true |
| Failed refresh, old passages still usable, marker (T07) | (1, 1) | true | N7 ⚠︎ | (1, 0, 1) | true |
| Exclusion tag masks an initial incident, usable text, no marker (T51) | (0, 1) | false | N8 ⊘ | (1, 0, 1) | true |
| Notes disabled, verified Summary remains, marker (T103) | (1, 1) | true | N3 ✓ | (1, 1, 0) | true |
| Switch from covered A to unused B (T57) | (0, 1) | false | N0 blank | (0, 0, 0) | false |
| Unknown original request, usable summary, marker (T112) | (1, 1) | true | UNKNOWN | (1, 0, 0) | true |
| Date and fingerprint without passages or proof of emptiness (T113) | (1, 1) | true | UNKNOWN | (0, 0, 0) | false |

The target `total` is one throughout this table. A retry without progress leaves N2 unchanged. In N6 or N7, losing all usable passages reduces `searchable` to zero and makes this scope unready. N8 masks the diagnostic while retaining the underlying counts.

**Evidence after restart.** v33 has no distinct N5 marker. The [native empty-input check](status-replay.md#what-v33-returned) produced an `Untitled` passage. A blank PDF with a useful summary can give N3. Only a verified empty **whole request** gives N5, including after reopening (T124). Without that evidence, keep UNKNOWN and recheck the full request on the next eligible pass. Do not infer the original mode or a particular failure from a saved summary.

**[Mixed batch](https://github.com/teav-lagrange/ZotSeek-Core/issues/198).** In T114–T115, each of two same-title parents starts with a searchable summary and no marker. One recovers. The pass reports one recovery. The v33 coverage pair changes from (0, 2) to (1, 2) and REST/MCP readiness becomes true. Target counts move from (2, 0, 2) to (2, 1, 1), with readiness true throughout. The other incident stays open.

## Access changes

Apply the same checks to JavaScript, the UI, REST and MCP. Check [Find Similar](../../src/core/search-engine.ts) sources and candidates before ranking, including on a warm cache. Recheck access after restart.

| Condition | Target behavior |
| --- | --- |
| Library loading or identity temporarily unresolved (T105, T107) | WAIT. Withhold affected results and counts. Report the resolved subset with `scopeComplete=false`. Defer cleanup. Recompute on resolution without recording a success (T106). |
| Confirmed group access loss (T108) | OUT. Exclude the group from results, similarity inputs and every count, including `total`. Keep local data pending a separate purge policy. |
| Confirmed parent deletion or restoration (T110–T111) | Reconfirm the stable identity before deleting across models. Cancel cleanup if the parent was restored. |
| Book filtered out (T116) | Exclude it from results and the denominator. Preserve the index and diagnostic. An exclusion tag instead suspends indexing and masks the diagnostic. |
| Notes disabled or mode narrowed (T103, T127) | Hide out-of-scope passages immediately. Count only eligible passages. Follow the [confirmation rules](operations.md#reducing-scope) before removing stored content. |

## Zotero counts in alpha-10

[Issue #231](https://github.com/teav-lagrange/ZotSeek-Core/issues/231) adds the [four counts in Settings](../USER_GUIDE.md#check-indexing-counts). The controls support Summary and Full text, with child notes on or off. The pass summary describes the work just committed. The counts describe the resulting state in the indicated population.

- [Settings and model completion](../../src/core/index-counts.ts) start with regular parents in My Library or all accessible libraries. The book filter removes a parent from the population. The exclusion tag preserves its counts and suspends indexing. A manual selection, collection update or repair reports its own scope. Repeated keys across collections count once. The same item key in two libraries counts twice.
- [The v34 reader](../../src/core/vector-store-v34.ts) matches the exact request in `item_models` and counts shared passages from enabled sources. A first failure leaves a row. A current success requires a success date, neither pending flag, and usable passages or evidence of a verified empty read. An unresolved local key makes a library count incomplete even when enumeration omitted that key.
- [Complete the model](../../src/ui/maintenance-preferences.ts) selects uncovered parents already in `items`, including attempts without passages. It skips inaccessible, filtered and tagged parents. A never-indexed parent contributes to Total but needs Update. A verified empty read contributes to Covered. Reopening without that evidence makes the request eligible for a full check.
- [Storage statistics](../API.md#getstats) count accessible rows for enabled sources across all models. For instance, two passages for A and one for B on the same parent give one stored paper and three passages. A search with A can only use its two. The file size includes retained data from inaccessible groups.

**Known bad vectors.** Refreshing the counts reads aggregates without decoding the embeddings. Until search or an item read detects damage, a matching stored passage is presumed usable. The store remembers detected failures in memory per model, parent and passage. A damaged passage prevents coverage for requests that include it. A remaining usable passage still permits search. Damage alone does not set `needs_retry`. Repair rechecks the affected material. A reconnect or external database change clears transient evidence, including proof of an empty read.

The [SQLite tests](../../test/vector-store-v34.test.ts), [population tests](../../test/index-counts.test.ts) and [preferences tests](../../test/index-counts-preferences.test.ts) exercise these rules. See the [native replay](status-replay.md#alpha-10-item-counts-in-zotero) for the installed XPI.

## Client compatibility

**Alpha-9 v33.** [JavaScript `api.getStats()`](../API.md#getstats), [REST `GET /zotseek/stats` and MCP `index_status`](../../src/server/http-tools.ts#L261-L275) describe the local index. The status calls take no selection filter. REST and MCP derive `ready` from `coverage.covered > 0`. Their `modelLoaded` reflects [`api.isReady()`](https://github.com/teav-lagrange/ZotSeek-Core/blob/v2.1.0-alpha-9/src/index.ts#L1064-L1072), which checks the embedding pipeline for the active model. JavaScript statistics have no `ready` field.

- [#144](https://github.com/teav-lagrange/ZotSeek-Core/issues/144) · [Model coverage](https://github.com/teav-lagrange/ZotSeek-Core/blob/v2.1.0-alpha-9/src/core/vector-store-sqlite.ts#L1703-L1714). `coverage.total` includes every non-orphan local identity across models. `coverage.covered` counts identities with an active-model marker. A first partial write can save passages without a marker. A marker alone guarantees neither a complete read nor usable passages.
- [#145](https://github.com/teav-lagrange/ZotSeek-Core/issues/145) · Storage. `indexedPapers` counts non-orphan parents with any stored passage. Two passages for A and one partial passage for B on the same parent plus one orphan passage give `indexedPapers=1` and `totalChunks=3`. Switching models or changing `topK` alone leaves these totals intact. Candidate filtering precedes the result limit. The [repair estimate](https://github.com/teav-lagrange/ZotSeek-Core/blob/v2.1.0-alpha-9/src/core/vector-store-sqlite.ts#L1035-L1049) separately counts marked parents with a document passage for that model.
- [#146](https://github.com/teav-lagrange/ZotSeek-Core/issues/146) · [Switching models](https://github.com/teav-lagrange/ZotSeek-Core/blob/v2.1.0-alpha-9/src/ui/model-preferences.ts#L20-L31). Decline the prompt to leave gaps. Accept or choose **Index remaining items** to process [eligible local identities missing a marker](https://github.com/teav-lagrange/ZotSeek-Core/blob/v2.1.0-alpha-9/src/core/indexing-engine.ts#L248-L257). A marked parent with a document failure can be missed. Switching back to A reuses saved vectors. A new paper absent from the index and a title edited while B was active both need a separate check. Use **Update Entire Library** for new or edited items and **Verify and Repair Index** to recheck damaged passages. A [resolved completion call](https://github.com/teav-lagrange/ZotSeek-Core/blob/v2.1.0-alpha-9/src/index.ts#L993-L1059) can also mean busy or cancelled. Recheck coverage, warnings and actual results.

**Alpha-10 v34.** The [access checks](status-replay.md#access-checks-for-alpha-10) still apply. The existing clients retain the same response fields and readiness rule. A single partially indexed parent can give `ready=false` over REST and MCP while Zotero can search its summary. A verified empty success can do the reverse. JavaScript pipeline readiness remains independent. [#277](https://github.com/teav-lagrange/ZotSeek-Core/issues/277) tracks a versioned external status in alpha-11.

## Zotero status column

The [column](../../src/ui/item-tree-column.ts) uses the [same request facts as the counts](../../src/core/vector-store-v34.ts). Only the column requests stored titles, abstracts and the most recent successful configuration for comparison. Each batch resolves up to 200 parents. Rendering stays synchronous. The column reads no files or embeddings and writes no status.

- **Priority.** Exclusion masks the diagnosis. On removal, read it again. An incident takes precedence over pending changes or truncation. Only a success for this exact configuration distinguishes N7 from N1 or N2. Searchable content distinguishes N2 from N1. See [N0–N8](README.md#item-states).
- **Edits.** A new modification date can prompt a background check. Compare the displayed title and abstract with the inputs used by [manual indexing](../../src/core/sources-v34.ts). A DOI-only edit preserves ✓. Relevant child changes invalidate the affected configurations even with automatic indexing off.
- **Unattempted extension.** Compare against one actual success for this item and model. Inspect only the added child types. If no sources were added and the earlier result is still valid, label it as previous until verification. A setting change creates no success or coverage count. A reduction never borrows a wider result.
- **Evidence.** The tooltip and accessible name distinguish both warnings and the blank states. A failed commit leaves no new diagnosis. For a committed incident, one known source type and reason can explain the last attempt during this session. No attachment key or failure history is saved for the column. After reconnect, show only the durable incident and current availability. Without proof of an empty read, use UNKNOWN.

Changes to the model, mode, note option or exclusion tag invalidate cached cells. Late reads cannot restore the old state. Newly discovered vector damage also invalidates the display. See the [native replay](status-replay.md#alpha-10-status-column-in-zotero).
