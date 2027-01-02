# Verify and repair a v34 index

**[Issue #230](https://github.com/teav-lagrange/ZotSeek-Core/issues/230) · 2027-01-02 · [Matrix v0.8](README.md)**

See the [user guide](../USER_GUIDE.md#update-repair-or-rebuild) for the two commands. This replay compares the [original v34 writer](activation.md) with the production XPI for #230. Both use the same [v34 schema](../schema/v34.sql).

## What the check establishes

[Repair](../../src/core/index-repair.ts) starts from active-model attempts and stored passages. This includes failed attempts with no passages and recoverable passages with missing configuration history. A selection narrows the candidates by library and item key. The command keeps never-attempted papers outside the repair. Use Update to add them.

The [pipeline](../../src/core/indexing-v34.ts) rereads every source in the confirmed request. It reuses valid vectors for identical text within the same item and model. The [writer](../../src/core/index-write-v34.ts) compares content, links, vectors and coverage under the write lock. When everything matches, the successful result keeps its original date and fingerprint. An ordinary Update can skip this inspection.

The [report](../../src/core/repair-diagnostics.ts) identifies the affected key and physical pages when known. A read failure, an embedding failure and a configured limit have separate messages. A missing history gives no evidence about the cause of an earlier failure. No individual failure history survives the session. A successful Summary repair can coexist with a pending Full text incident.

## Reproduce the native checks

Use disposable Zotero 11 profiles, each with a separate data directory. All damage examples use **synthetic v34 fixtures with Zotero closed**. Never edit a personal index or the Zotero database. Start with four parents, each with one three-page PDF and one child note. Save the original passage text, source keys, locations, vectors, success markers and search results. Compare them again after restart.

| Scenario | Production XPI observation |
| --- | --- |
| T96. Remove one passage from page 2 without changing the source fingerprint. Decline the whole repair, then repair only the affected item. | Declining leaves the index intact. The selection restores one passage and reuses seven vectors. The report names the PDF key and page 2. |
| Change text and location on another paper without changing the passage count. Replace a note key on a third. Remove the configuration row on the fourth. | The original v34 report counted one repair. The new whole-index report counts all three, distinguishes uncertain history and restores the original content and links. Repeating the command checks four, repairs zero and reuses 32 vectors without changing SQLite’s data version. |
| In a separate fixture, damage the length, numeric values and Base64 encoding of three vectors. | Search initially returns 29 healthy passages. A targeted repair restores one and the whole repair restores two more. All 32 match the original after restart. |
| T117. Pause a targeted Full text repair with notes on 16 papers. Quit Zotero while paused. Restart with Summary selected. | The native prompt offers the original request. Confirmation rechecks 16 items, repairs one and leaves a changed paper outside the selection untouched. The marker clears. The next Update returns `unchanged`. |
| #208. Shorten a snapshot cache and restore it without changing the file. | The suspect read keeps the last verified text and opens an incident. After recovery, the two snapshots retain distinct keys. |
| #220 and T101. Reject one note on a local embedding server, with an unavailable PDF and a changed parent title in separate runs. | Summary can recover the note while Full text remains pending. A failed refresh keeps the earlier title, passages and links together. |
| #221. Fail page 2 and bring it back. Make the primary PDF unavailable with a readable supplement. | Pages 1 and 3 remain searchable on first coverage. Once both PDFs have been verified, a failed reread after reordering preserves all 13 passages and the main PDF’s links. |
| T21 and T104. Raise a passage limit in one fixture and delete a single note in another. | The limited paper grows from 2 to 7 passages on repair. Deleting one of four notes removes only its passages. |
| Remove access to a synthetic group during confirmation. | The report warns about the incomplete check and omits the inaccessible key. The local group passages survive restart. This exercises local removal only. |

## Test environment and results

The baseline is the v34 XPI from [#281](https://github.com/teav-lagrange/ZotSeek-Core/pull/281), built from `f82f56d`. Both packages retain the development manifest version `2.1.0-alpha-9`. The candidate archive has SHA-256 `b86df9d2e779c553f8b43b8545f14caecc93b09db2f4abfb5ab6da28e96f17e1`.

- macOS, Zotero 11.0.1 (20261230132535), SQLite 3.53.2, local CPU inference and a controlled loopback model. The replay used native windows in English and included two separate profiles to check the French and Simplified Chinese repair labels. On this installation the host’s Cancel button stayed in English. Separate cases covered Summary and Full text with notes off and on, refusal, cancellation, suspended access to notes and a different active model.
- We used 25 disposable profiles and 57 launches, including 31 candidate launches. We compared 189 common observations. The candidate had 214 observations including restart checks. These include repeated actions across the same items.
- All 52 candidate `unchanged` results left the observing connection’s `PRAGMA data_version` unchanged. The 9 measured with the loopback model made no embedding requests. PDF text may still be read.
- 302 JavaScript checks and 600 PDF link checks on the candidate. Link checks compared attachment keys and page numbers without opening the reader.
- The Node.js MCP client (SDK 1.27.1, Streamable HTTP, protocol `2025-06-18`) matched REST and OpenAPI on the candidate’s 854 response pairs. The 684 reference pairs included 24 errors in the intentionally damaged vector fixture.
- Main processes exited successfully. SQLite quick checks and foreign key checks passed. Both builds showed the sandbox’s Gecko child shutdown warning.

## Boundaries

- Repair checks vector representation, dimensions and finite values. A plausible but incorrect vector cannot be detected from its shape. Bulk statistics count stored rows before verification. In the damaged-vector fixture they still showed 32 stored passages while 29 were usable. Recheck counts after repair. [#231](https://github.com/teav-lagrange/ZotSeek-Core/issues/231) covers the Zotero counters.
- A successful repair applies to the confirmed request. Search follows the current preferences. A PDF cache cannot establish a physical page number.
- Repair keeps its own [resume marker](../../src/core/indexing-resume.ts), independent of a suspended notes backfill. The saved scope contains the model, mode, note option and optional stable selection. Resume asks again, uses current passage limits and checks permissions. A different repair requires confirmation to replace the marker.
- [SQLite integration tests](../../test/indexing-v34.test.ts), [storage checks](../../test/index-store-v34.test.ts) and [resume tests](../../test/indexing-resume.test.ts) cover failures and races separately. The [candidate replay](https://github.com/teav-lagrange/ZotSeek-Core/issues/276) remains a release check.
