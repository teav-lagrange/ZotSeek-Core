# Index status and client replay

[Issue #223](https://github.com/teav-lagrange/ZotSeek-Core/issues/223) · 2027-01-02 · [Matrix v0.8](README.md) · [Expected counts](status.md) · [Source replay for #219](baseline.md)

The published [alpha-9 XPI](https://github.com/teav-lagrange/ZotSeek-Core/releases/tag/v2.1.0-alpha-9) uses schema v33. A partial write can leave a searchable summary while the clients report `ready=false`. Losing the last passage can produce the opposite result. Keep the existing fields stable until clients can opt into [request-specific counts](status.md#client-compatibility).

## Reproduce the comparison

1. Check the [release fingerprint](https://github.com/teav-lagrange/ZotSeek-Core/issues/225). Install the XPI in a disposable profile with synthetic data, sync disabled and a loopback-only server. Use a fresh profile for each history. Keep its data across restarts.
2. Before searching, record active-model markers, passage counts, `api.getStats()`, `api.isReady()` and storage totals from the preferences provider. Compare `GET /zotseek/stats` with MCP `index_status`.
3. Request semantic passages with minimum similarity 0 and a limit of 100. Compare `api.search`, `api.searchQueries`, REST `search` and MCP `search` by identity, source and page. For the mixed batch, unresolved key and group, check both directions of `findSimilarByIdentity`, REST `similar` and MCP `find_similar`. Record the column value, pass result and observed search results separately.
4. Repeat unchanged requests and reopen the same profiles. Run SQLite `quick_check` on both databases after each session.

**Native evidence.** Zotero 11.0.1 (build 20261230132535), SQLite 3.53.2, macOS arm64. Eleven profiles, 26 sessions, 69 checkpoints. Both databases passed all 26 checks. A separate Node 26.15.1 process used HTTP fetch and MCP SDK 1.27.1 over Streamable HTTP (protocol 2025-06-18), including initialization and tool discovery. The 186 decoded response pairs matched and passed [OpenAPI](../../api/openapi.yaml) payload checks. They comprise 69 status, 87 search (including three expected group errors) and 30 similarity pairs. Agreement between transports can reproduce the same defect.

## What v33 returned

Pairs below are `(coverage.covered, coverage.total)`. Column values come from the registered Zotero item-tree provider. Counts in the final column are **target expectations** in the order `(searchable, covered, pending)`.

| History | Observed on alpha-9 | Target |
| --- | --- | --- |
| New parent, then unavailable PDF, retry and restart (T03–T04) | Blank column. (0, 0) became (0, 1). The summary was searchable while `ready` stayed false. | N0 then N2 ◌ (1, 0, 1), ready even after retry. |
| Two same-title parents, different keys (T114–T115 batch variant, both retried) | Two missing PDFs gave (0, 2). Restoring one gave (1, 2), one success, one extraction failure and eight hits across two parents. Stable after restart. | (2, 0, 2) → (2, 1, 1). Both remain searchable. |
| Page 2 unreadable twice (T63–T64) | Five hits including the summary and pages 1 and 3. Seven hits covering pages 1–3 after recovery. | N2 ◌ → N3 ✓. Verify page links as well as counts. |
| Cap raised from 3 to 100, then PDF unavailable after a title edit | Update kept three hits until Repair restored seven. The failed refresh retained all seven, ↻ and (1, 1) across restart. | N4 ◐ → N3 ✓. The subsequent failure gives N7 ⚠︎ (1, 0, 1) while the earlier passages remain usable. |
| Empty title, display title and abstract, no other sources (T12, T124 comparison) | The [fallback title](../../src/core/text-extractor.ts#L293-L295) produced one `Untitled` hit, ✓ and (1, 1), including after restart. This did not exercise a verified empty success. | Only a verified empty request gives N5 blank (0, 1, 0), unready. Tested as a matrix fixture. |
| Last passage removed from a disposable index, marker retained (T113) | After restart, ✓, (1, 1) and `ready=true` with zero hits and zero stored passages. Update restored the hit. | UNKNOWN (0, 0, 0). Recheck the whole request. |
| Intentional Summary, then Full text with a readable PDF | After restart, Update returned unchanged with one summary and (1, 1). | Known extension gives N6 ↻. Without the history (T112), only searchability is established. |
| Mask and unmask a partial parent (T51), then filter a separate book in Full text (T116 variant) | ⊘ skipped the pass and left the summary searchable. Filtering a covered book hid every hit while retaining (1, 1) and `ready=true`. | Count the underlying N2 for the tag. Remove the filtered book from the denominator. |
| Disable notes in Full text with one child note and no deletion (variant of [T103](baseline.md)) | All eight hits remained, including the note key, even after Update. | Hide the note immediately. Confirm a reduction before deleting its passages. |
| Collections {A, B} and {B, C}, C never indexed | Four memberships, three distinct Zotero keys, (2, 2) in local statistics. | Count three parents once each, including C. |

### Model completion

Use Summary with the bundled model A and a local deterministic 32-dimensional server fixture B. Switch at startup in the order A → B → A → B. On first selecting B, the A passage remained stored, with (0, 1) and no B hit. Filling B produced (1, 1) and two stored passages. Edit the title under B and add a never-indexed parent. Back on A, filling gaps returned a live title with the old snippet and missed the new parent. Update produced (2, 2) and three stored passages. B then went from (1, 2) to (2, 2) after filling, with four stored passages and two B hits.

This checks model selection and completion through the installed API. The preferences prompt, visual layout and accessible tooltip still need interactive verification. See [the user guide](../USER_GUIDE.md#choose-an-embedding-model) and [client expectations](status.md#client-compatibility).

### Access and identity

Create two same-title parents in a personal library and a synthetic group. Start a request while the group is loading. Unload the group item twice and observe resolution during the calls. In these runs Zotero resolved the item by the end of the calls. They do not prove behavior throughout a prolonged wait. In a separate disposable index, substituting an unmatched key kept an identity unresolved across restart.

Remove only the synthetic group locally. Confirm that Zotero no longer registers it, repeat the calls and restart. This simulates local loss of access. Remote membership revocation was untested.

| Consumer | Observed after group removal | Expected under A6 |
| --- | --- | --- |
| JavaScript `api.searchQueries`, REST and MCP search | Only the personal item remained in unrestricted results. Explicit group requests returned HTTP 400 and MCP tool errors. | Continue checking scope on each request. |
| JavaScript `api.search` | Both items remained, one with an unresolved numeric ID. | Withhold unresolved results. |
| Find Similar in JavaScript, REST and MCP | The missing group item remained a candidate with its title and key. It also worked as the source for finding the personal item. | Check access for source and candidates before ranking. |
| Status | Both markers remained in (2, 2) after restart. | Only the personal item counts in the resolved scope. Retain the group data pending a separate purge policy. |

The unmatched-key fixture showed the same search and similarity split. Withhold an unresolved identity and flag incomplete counts until resolution. A lost group is outside scope. Neither observation establishes permanent deletion of an individual item.

## Access checks for alpha-10

[#275](https://github.com/teav-lagrange/ZotSeek-Core/issues/275) repeats the [access comparison](#access-and-identity) on the published alpha-9 XPI and a development snapshot built for production. Both use v33. The following observations apply to the snapshot.

| Matrix case | Result in Zotero 11.0.1 |
| --- | --- |
| T105 and T106 | Hold the group in a loading state. Only the personal item is counted and returned. After loading, both items are available on the next request. |
| T107 | Unload the group parent. It stays hidden until Zotero resolves it again, which can happen during a keyword search. A separate unmatched key stays hidden across restart. Settings reports incomplete counts until the key is restored. |
| T108 | Remove the synthetic group locally. The personal item remains, coverage becomes (1, 1) and the scope is complete. Repeat and restart with the same result. Both original index entries retain their passages. |
| Ranking and open windows | With a third, less similar personal paper and a limit of one, that paper replaces the inaccessible winner. The search window and both Find Similar windows clear stale lists and disable actions. A fresh search returns the available papers. |

Find Similar rejects the inaccessible source and excludes it from candidates in the reverse direction. A stable key uses the existing missing-source error. Calling `api.findSimilar(id)` before Zotero loads the local object can reject with `UnloadedDataException`. Neither case returns stored details.

**Client checks.** Six disposable profiles per XPI, 36 sessions in total. The JavaScript calls and the Zotero windows were checked separately from Node 26.15.1 HTTP fetch and MCP SDK 1.27.1 over Streamable HTTP (2025-06-18). All 1,128 REST/MCP response pairs agreed and passed payload validation. The snapshot accounted for 564 pairs, including 54 expected refusals. All 72 database quick checks passed. The development build also passed 18 internal checks. The suite deliberately skips the destructive `clear()` test.

**Isolated v34 store.** A separate extension exercised the default [access check](../../src/core/item-access.ts) through [IndexStoreV34](../../src/core/index-store-v34.ts) on one disposable profile over four launches. All 109 assertions passed. The group’s passages, embeddings, timestamps and hashes survived two restarts after local removal. A confirmed trash operation removed only the test personal item. SQLite 3.53.2 integrity and foreign-key checks passed.

This tests local group removal. Remote membership revocation remains unverified. [#229](https://github.com/teav-lagrange/ZotSeek-Core/issues/229) activates v34 in the XPI. Repeat these client checks on that integrated build in [#276](https://github.com/teav-lagrange/ZotSeek-Core/issues/276).

## Alpha-10 item counts in Zotero

[Issue #231](https://github.com/teav-lagrange/ZotSeek-Core/issues/231) · 2027-01-02 · [Counting rules](status.md#zotero-counts-in-alpha-10)

The reference was the [#230 XPI](repair.md) on v34. The candidate SHA-256 was `c69ec5bc35807260f2bd66db5e7e31e2a906becca53f317ce2e890bdc13ce4f6`. Both packages retained the development manifest version `2.1.0-alpha-9`. We used Zotero 11.0.1 with SQLite 3.53.2 on macOS, the bundled `nomic-embed-text-v1.5` model and a synthetic 32-dimensional loopback model. Each disposable profile used its own data directory.

The candidate ran in ten profiles over 18 launches. We compared the Zotero controls, progress windows, JavaScript calls and SQLite rows at 71 observation points, including 41 operation reports. The reference added eight profiles, 16 launches and 67 observations. Repeated observations can exercise the same matrix case. The counts below are **searchable, covered, pending**.

| Reproduce on synthetic items | Observed on the candidate |
| --- | --- |
| T03–T04, T114–T115. Give two same-title papers readable summaries and unavailable PDFs. Repair one. | One partial paper gave (1, 0, 1) with a semantic hit and legacy `ready=false`. Both failures displayed their own keys. Library counts moved from (2, 0, 2) to (2, 1, 1). The selected repair reported (1, 1, 0). |
| T51, T06–T08. Tag the remaining parent, remove the tag, restart and complete the model. Change one paper and fail its refresh. | The tag suspended completion while keeping the incident. Completion restored (2, 2, 0). The change gave (2, 1, 0), the failure (2, 1, 1) and recovery (2, 2, 0). The verified passages remained available. |
| T12, T113, T124. Index a parent with no text, restart and complete the model. | (0, 1, 0) with zero hits and legacy `ready=true`. After restart the request lacked proof of emptiness and gave (0, 0, 0). A new check restored (0, 1, 0). |
| T103, T116. Switch both modes and the note option. Limit an item. Filter a book awaiting work. | Four requests counted one parent. Disabling a sole source hid it immediately. Confirming a reduction removed its passages. A configured limit retained coverage. Completion skipped the filtered book, which the reference had processed. |
| Index overlapping collections, leave a fourth parent unindexed, and separately switch A → B → A. | Three distinct papers in the operation and four in Settings. Declining the model prompt left storage intact. Accepting completion through the button added only the eligible tracked paper. Returning to A reused its passages. |
| T105–T108. Load a group, unload one parent, then remove the group locally. | The loading group gave one resolved parent and an incomplete warning, then two parents. On item unload, the earlier API read counted one and Zotero resolved the second during enumeration. The unmatched-key test below covers sustained uncertainty. After group removal only the personal parent counted. Group passages survived restart. |
| With Zotero closed, replace all seven vectors of one parent with wrong-width vectors. Search, refresh, repair and restart. | Storage retained seven passages. After detection Zotero showed (0, 0, 0). Repair restored all seven hits and (1, 1, 0) across restart. The legacy coverage field still counted the stored success before repair. |

**Clients and limits.** The Node 26.15.1 client used MCP SDK 1.27.1 over Streamable HTTP, protocol `2025-06-18`. All 418 candidate REST/MCP pairs agreed and passed OpenAPI checks (50 status, 300 search, 68 similarity). Including the reference gave 800 pairs. Database quick checks and v34 foreign keys passed. Main processes exited normally. Both packages showed the sandbox's Gecko child shutdown warning.

We checked labels in English, French and Simplified Chinese. The #231 build could still leave partial first coverage blank and show ✓ after vector damage. The next replay covers the column. Remote group revocation was outside this local exercise.

## Alpha-10 status column in Zotero

[#232](https://github.com/teav-lagrange/ZotSeek-Core/issues/232) and [#253](https://github.com/teav-lagrange/ZotSeek-Core/issues/253) · 2027-01-02 · [Display rules](status.md#zotero-status-column)

The production XPI for this change had SHA-256 `a3a11def2b213b6d3539fb4fb4133e90442b7d8d23234bc0d868b8872024dfd3`. It retained the development manifest version `2.1.0-alpha-9` and created a fresh v34 index. Zotero 11.0.1 on macOS ran headlessly with synthetic data, the bundled Nomic model and a deterministic 32-dimensional loopback model. A separate test extension inspected the item list and triggered Zotero's own tooltip with synthetic mouse events.

We checked **144 cells and 43 open tooltips** in 12 disposable profiles over 17 launches. Each of the English, French and Simplified Chinese profiles exercised N0–N8. We compared the glyph, accessible name, role and tooltip text. Spoken output and physical hover timing were outside this test.

| Reproduce | Observed |
| --- | --- |
| Start with a blank parent and a missing PDF. Retry, add a summary, exclude the parent, remove the tag and restore the PDF. | N0 → N1 → N1 → N2 → N8 → N2 → N3. An unsuccessful retry with a searchable summary kept ◌. |
| Change the title, interrupt the PDF read, then repair. Repeat with a configured limit. | ✓ → ↻ → ⚠︎ → ✓. Seven passages remained searchable through the failed refresh. A separate failure with no passages had a different explanation. Recovery restored ◐ when the limit applied. |
| Temporarily move a three-page PDF during page 2 extraction. | Pages 1 and 3 remained searchable with ◌. Repair recovered all three. Summary alone succeeded without reading the PDF. |
| Switch modes and child notes, with and without added sources. | Added work produced ↻. With no additions, the earlier ✓, ◐ or verified empty result remained explicitly labelled. Only a verification pass dated the new request. |
| Restart after first failure, first partial coverage, failed update and verified emptiness. | N1, N2 and N7 survived without the earlier source or cause. N5 became UNKNOWN until rechecked. |
| Switch models eight times. Save a DOI edit, run **Index Selected Items**, then repeat with a title edit. | All four pairs across two models before and after restart gave ✓ and one unchanged item for the DOI. A title edit gave ↻, then ✓ with the new title in SQLite. A could be current while B was partial. |
| Scroll and refresh an 80-item list. Unload and reload a parent separately. | Eight list checks retained the correct item status. A temporarily unresolved ◌ returned after loading and became ✓ after repair. PDF and note rows stayed blank. |

Across 64 comparable observations against the #231 build (five profiles, six launches), the stored flags, presence of a success date, source types, models and page links agreed. The glyph changed at 34 points. SQLite 3.53.2 quick checks passed on both databases and v34 had no foreign key violations. Main processes exited normally. A Gecko child reported signal 11 at shutdown after measurements.

The [automated column replay](../../test/item-tree-column.test.ts) checks display decisions for 124 matrix cases using supplied facts, including the HTML adaptations. It excludes T34, T39, T40 and rejected T102. These checks and the targeted native observations leave the [release candidate replay](https://github.com/teav-lagrange/ZotSeek-Core/issues/276) separate.

## Executable checks

- [Search and ranking](../../test/search-accuracy.test.ts), [live identity and v34](../../test/item-access.test.ts), [counts](../../test/access-counts.test.ts) and [open dialogs](../../test/search-dialog.test.ts) cover T105–T108.
- [Scoped counts](../../test/index-counts.test.ts) and [v34 request status](../../test/vector-store-v34.test.ts) cover unresolved local keys, overlapping scopes, model completion and damaged vectors. [Preference tests](../../test/index-counts-preferences.test.ts) check late reads and action buttons.

- [`npm test -- indexing-counts`](../../test/indexing-counts.test.ts) checks A6 and A7 on synthetic inventories derived from the agreed matrix cases. [T102 remains a rejected transaction](baseline.md).
- [`npm test -- index-status-baseline`](../../test/index-status-baseline.test.ts) checks the v33 baseline reader, semantic results and model completion. It also checks the REST and MCP handlers with the active v34 file. Change these baseline assertions deliberately when introducing the versioned status contract.
- Repeat the native comparison for [#233](https://github.com/teav-lagrange/ZotSeek-Core/issues/233). Include an actual empty success, a long unresolved interval and an access change across all clients. Check both versions of status independently of pipeline readiness.
