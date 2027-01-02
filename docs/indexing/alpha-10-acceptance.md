# Alpha-10 XPI acceptance in Zotero 11

**2027-01-02 · [#276](https://github.com/teav-lagrange/ZotSeek-Core/issues/276) · [Matrix v0.8](README.md) · [Case tracker](alpha-10-cases.csv)**

The candidate passed the checks below for **Summary and Full text, each with child notes on or off**. Use a [disposable profile with its own data directory](../USER_GUIDE.md#back-up-or-upgrade-an-index). Start with synthetic items and sync disabled. No migration or import is needed.

## Reproduce the main user journey

Use the bundled Nomic model and an article with a summary and one three-page PDF. Check the [status column](../USER_GUIDE.md#indexing-status-column), search and [item counts](../USER_GUIDE.md#check-indexing-counts) after each step. For an unavailable PDF, withhold both the test file and its cached text. Restore both before recovery.

| Action | Column | Searchable passages in this fixture | Check |
| --- | --- | ---: | --- |
| Index the Summary | ✓ | 1 | Only Summary has a success date. |
| Select Full text | ↻ | 1 | The preference alone writes no success. |
| Index with the PDF unavailable | ◌ | 1 | Full text has an open incident and no previous success. |
| Retry without restoring it | ◌ | 1 | No duplicate and no false success. |
| Restore the PDF and update | ✓ | 7 | All three pages are linked to the right attachment. |
| Withhold it again and repair | ⚠︎ | 7 | The last verified date, fingerprint and passages survive. |
| Restore it and repair again | ✓ | 7 | All seven vectors are reused. The next Update reports unchanged. |

This sequence passed four times. We used the same parent with a second model, switched back for a same-title parent and repeated after restarting with a third parent. A new identity lets the first Full text attempt start without a prior success.

## Evidence and scope

The [source revision](https://github.com/teav-lagrange/ZotSeek-Core/commit/2221053a3abb6b784f71307210e3519740750c6e) was staged in an isolated copy with `npm run release -- 2.1.0-alpha-10`. Only the version files differed from that revision. All 33 XPI entries matched the production build. The digest identifies this review artifact. Recheck the packaged artifact at publication.

| Build | SHA-256 |
| --- | --- |
| `zotseek-2.1.0-alpha-10.xpi` | `f2ac9bf3770a226cd20f784191cffba1b0fa935fab6ca6425a8b393792d1df3b` |
| [Published alpha-9](https://github.com/teav-lagrange/ZotSeek-Core/releases/tag/v2.1.0-alpha-9) | `1357bff15cb06a0b3e13b145fa1c11b898b635668362e2c8b47ad1ead85238ff` |

Zotero 11.0.1 (20261230132535), SQLite 3.53.2, macOS. A separate observer drove headless Zotero with synthetic libraries, local CPU inference (`nomic-embed-text-v1.5`) and deterministic 32-dimensional loopback models for switching and controlled failures. The retained runs span 54 profiles and 111 launches, including two with alpha-9.

The [tracker](alpha-10-cases.csv) joins [cases.csv](cases.csv) by ID. `start` and `selected` give the model (A/B), mode (R for Summary, T for Full text) and child notes (+/−). The `native_check` column points to related observations for 105 direct cases, all 15 adaptations and the T102 counterexample. A reference can cover one part of a case. The automated replay supplies facts to the renderer independently of these observations.

- `npm test -- indexing-matrix` checks all 128 decisions. `npm test -- item-tree-column` checks both ends of 109 direct and 15 adapted cases, including the previous-result label.
- T34, T39 and T40 require Intermediate and remain deferred. T102 is a rejected write. T101 and T102 produce the same warning, so compare stored content.
- Four applicable rows have automated evidence only. [T65 and T78](../../test/indexing-v34.test.ts) exercise a recovered page during another embedding failure and an unresolved child key. [T71](../../test/sources-v34.test.ts) checks unknown page totals. [T111](../../test/index-store-v34.test.ts) races restoration against cleanup.

## Storage

Fresh installation and replacement of alpha-9 created a separate empty [v34](../schema/v34.sql). A pending v33 job stayed dormant. Digests and modification times of the real v33 index, a synthetic v10 sentinel and six sidecar sentinels (journal, WAL and SHM) stayed unchanged. Switching back to alpha-9 exposed only its one indexed item. Reinstalling the candidate recovered both v34 items. Reconnect, disable, enable and uninstall were checked separately.

For T90, a test-only SQLite trigger aborted the second replacement in a two-parent batch. We removed the trigger before restart. Both previous snapshots, search results and incidents survived. A subsequent pass recovered 14 passages. SQLite checks passed, with no v34 foreign key violations.

## Column

The dedicated column runs checked 185 cells, 43 native tooltips and 90 progress reports. N0–N8, accessible names and the two warning labels agreed in English, French and Simplified Chinese. A DOI edit remained ✓ and manual indexing reported unchanged. A title edit gave ↻ then ✓ across both models and restart ([#253](https://github.com/teav-lagrange/ZotSeek-Core/issues/253)).

Exclusion masked an incident or a pending change. Removing the tag restored the current state. Confirmed removal of the last text gave N5 after a full read. Restart gave UNKNOWN until another complete read verified emptiness. Raising a limit alone left ◐. A subsequent failure took precedence over the limit. The installation and transition runs checked another 88 cells, including simultaneous update and retry flags in N2 and N7.

## Requests

Two snapshots, three PDFs including supplements and four notes yielded 1, 5, 6 and 10 sources in R−, R+, T− and T+, respectively. The corresponding passage counts were 1, 5, 35 and 39. An automatic reduction and a declined manual reduction preserved storage. Confirming T+ to R− with 14 passages left one. Returning to an incomplete Full text request with both flags set still showed ◌.

In T43–T49 a rejected note left the summary available. Recovery added the note. Confirming its exclusion removed the passage. When notes were enabled again, a failed read kept the earlier success date until recovery. T103–T104 confirmed that deleting one note preserved the other note's key and disabling notes removed the remaining passage after confirmation.

| Adapted cases | Native setup and observation |
| --- | --- |
| T31–T33, T72–T76 | Full text with snapshots and no PDFs. Two distinct keys survived partial recovery. A shortened cache kept verified content until restoration (#208). |
| T50, T80, T81, T84 | Full text ignored a disabled note and reacted to abstract or snapshot changes. Summary ignored the PDF. An EPUB added no work. |
| T99 → T98, T100 | Select Full text without attachments or enable notes with no notes present. The prior result remains labelled. Only a verification pass dates the new request. |

## Sources

- **#220 and T101.** Reject a note embedding while editing the parent. Two failed refreshes kept the verified title, text, vectors, keys, pages, date and fingerprint together. Repair replaced them together. Summary could recover its note independently of an unavailable PDF.
- **#221 and navigation.** Pages 1 and 3 stayed searchable through three failed reads of page 2. Seven REST/MCP links opened the native reader on the expected attachment and page, including after restart and on a reordered supplement. Cached PDF text kept its key without inventing a page. An automatic failure stayed pending without a timer retry across restart. A manual retry recovered the file.
- **#230 and interruption.** With three damaged vectors, 32 passages stayed stored while searches returned 29, then 30 after targeted repair and 32 after global repair. Cancellation left 12 new parents untouched. A paused repair resumed its original 16-item selection, mode and notes after restart. A concurrent edit remained pending. The [repair replay](repair.md) describes the fixtures.
- **T92 and T128.** Reordering attachments preserved their keys and pages. All 64 unchanged passes in this suite left the observer's SQLite `data_version` unchanged. The 21 using a loopback model made no embedding requests.

## Counts

Two same-title parents moved from (2, 0, 2) to (2, 1, 1) after one repair, in searchable, covered, pending order. Overlapping collections counted each parent once. A filtered book stayed out of the denominator. A parent with seven known invalid vectors contributed (0, 0, 0) until repaired. Missing configuration history left valid text searchable with UNKNOWN. Failure on model B left A current. An inactive model's pending repair stayed separate.

## Access

While loading was held or a key remained unresolved, the count warned of incomplete scope. Local group removal cleared open results, blocked Find Similar from that source and excluded its candidates before ranking, including on repeat and after restart. The next eligible result filled the single available slot. Stored group data survived. Deleting a synthetic parent left its namesake intact.

JavaScript searches agreed with the HTTP results on the compared passages. Across the source and client runs, 1,447 paired REST/MCP responses matched and passed OpenAPI checks, including 54 expected refusals. The client used MCP SDK 1.27.1, Streamable HTTP and protocol `2025-06-18`.

## Remaining differences and limits

- Zotero's readiness follows searchable items. REST/MCP still use `coverage.covered > 0` ([#277](https://github.com/teav-lagrange/ZotSeek-Core/issues/277)). They can disagree on partial or verified empty items. During loading, JavaScript similarity by local ID can raise `UnloadedDataException`. The stable-identity request withheld results.
- Main processes exited normally. A Gecko child reported signal 11 at shutdown in confinement. One Zotero log also showed an access to an already closed database. Integrity checks and restarts succeeded.
- The runs used synthetic pointer events and inspected the active PDF tab. Speech output, visual layout, live remote group revocation and [performance](https://github.com/teav-lagrange/ZotSeek-Core/issues/225) remain outside this check.
