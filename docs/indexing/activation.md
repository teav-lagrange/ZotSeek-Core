# SQLite v34 in the production XPI

**[Issue #229](https://github.com/teav-lagrange/ZotSeek-Core/issues/229) · 2027-01-02 · [Matrix v0.8](README.md)**

Use a disposable Zotero 11 profile **with its own data directory**. The development XPI still reports `2.1.0-alpha-9` until release preparation. It creates an empty `zotseek-core-v34.sqlite` from [the reference SQL](../schema/v34.sql). It leaves the old index in place. There is no migration or automatic import.

## What to review

1. Selection, library Update, automatic indexing, model completion, notes backfill and Repair use [one pipeline](../../src/core/indexing-v34.ts). Each pass fixes the model, scope and limits at launch. [Source reading](../../src/core/sources-v34.ts) keeps attachment and note keys separate.
2. An ordinary pass compares the full versioned fingerprint for that configuration after reading. A matching, current result with passages can skip embedding and writing. Repair also checks for missing passages. [Decision and SQLite tests](../../test/indexing-v34.test.ts) exercise T92, T128 and T96.
3. [The writer](../../src/core/index-write-v34.ts) commits up to ten items per checkpoint. A partial first attempt can contribute verified passages. A failed refresh retains the last verified content and records a retry. Confirmed removals still apply. Compare stored text, keys, vectors, links and last success to distinguish T101 from the rejected T102.
4. [Search and counts](../../src/core/index-reader-v34.ts) apply the current scope and access checks. Narrowing a preference immediately hides excluded passages. [Removal requires confirmation](operations.md#reducing-scope).

## Native replay

We compared the [published alpha-9 XPI](https://github.com/teav-lagrange/ZotSeek-Core/releases/tag/v2.1.0-alpha-9) with the production build on macOS, Zotero 11.0.1 (20261230132535), SQLite 3.53.2. The candidate XPI SHA-256 was `7a1f3d1c88593b454b9c50b6666a4fa5438ef5b9e8b111f7adcec84abab1953a`. All 33 entries matched the production build.

We used 9 baseline and 12 candidate profiles with synthetic libraries, 43 launches in total. The 158 common observations and 186 candidate observations include repeated requests and restarts. The [matrix tests](../../test/indexing-matrix.test.ts) check all 128 rows separately. Native checks cover selected histories from the [source](baseline.md) and [status](status-replay.md) baselines.

| Reproduce in a dedicated profile | Observed on v34 |
| --- | --- |
| Replace alpha-9 with the candidate. Reopen, reconnect, disable, enable and uninstall. | Five tables match v34. The old databases and their journal files keep their timestamps and digests. No v33 job resumes. Uninstall removes the v34 database and plugin preferences. |
| Add two snapshots, three three-page PDFs and four child notes to one parent. Index Summary, Summary with notes, Full text and Full text with notes. | Respectively 1, 5, 6 and 10 distinct sources yield 1, 5, 35 and 39 passages. Alpha-9 kept 5 passages at the last step. Reopening preserves the candidate’s 39. |
| Delete one note, disable notes, then switch to Summary. Try an automatic pass and decline a manual reduction before accepting it. | T104 leaves 38 passages. With notes off, 35 are visible. Storage stays at 38 until confirmation. Summary exposes one passage and confirmation keeps one. Restoring Full text with notes yields 38. Another model keeps its own data. |
| Interrupt page 2 on first coverage. Restore it, add a supplement, reorder the list and fail the main PDF. | Pages 1 and 3 remain searchable. Repeated attempts add 5, 0 and 0 passages. Recovery yields 7 and then 13 with both PDFs. A failed refresh keeps all 13 and the verified links. Cached PDFs keep separate keys without invented page numbers. |
| Shorten one snapshot cache to 15 characters, then restore it (#208). Replace a PDF while its replacement is unavailable. | The suspect snapshot leaves 17 verified passages and a retry. A complete cache recovers at unchanged file metadata. Confirmed PDF removal drops the old passages while the replacement remains pending. |
| Reject a child note embedding with HTTP 422 after an edit to the parent (#220). Repeat across a restart. | T101 keeps the verified title, text, vectors, keys, date and fingerprint. Summary can recover the note independently of an unavailable Full text PDF. |
| Retry a missing PDF (#221). Restart and restore the file at unchanged size and timestamp. | Three attempts add 1, 0 and 0 passages. No automatic retry occurs during two 3.2-second idle windows around restart. Explicit Update recovers the file. |
| Edit notes, PDFs and a date in Summary without notes. Edit the title, then the abstract. Change preferences or edit an item while reading. | Six irrelevant changes trigger no automatic pass. Title and abstract edits each trigger one. The running request stays fixed. A concurrent change remains pending (T88). |
| Cancel a 12-item selection and repeat after restart. Separately prepare a v34 collection checkpoint and accept the native resume prompt. | The repeated selection succeeds. Resume processes only the two collection items and clears the v34 marker. The v33 marker survives. |

The local CPU model exercised normal indexing. A loopback embedding server supplied controlled failures and a second model. All 36 candidate `unchanged` results left the observer’s SQLite `data_version` unchanged. Ordinary checks can reread PDF pages. Performance measurements belong to #225.

## Clients and limits

- The candidate passed 236 JavaScript search checks. We verified 258 PDF link occurrences by attachment key and page. Opening the reader was outside this check.
- The Node.js MCP client (SDK 1.27.1, Streamable HTTP, protocol `2025-06-18`) matched REST across 855 response pairs. The 481 candidate pairs included 51 statistics responses, 306 searches, 120 successful similar-item responses and four expected errors for an unindexed source. Both clients matched the OpenAPI contract.
- SQLite integrity and foreign key checks passed. All main processes exited with status zero. The sandbox reported abnormal Gecko child shutdowns on both builds.
- The harness exercised real dialogs headlessly and used a prepared checkpoint for resume. Remote group revocation and system crashes remain unverified. The [repair replay](repair.md) covers #230. User-facing counts (#231), symbols (#232) and the final candidate replay (#276) have separate acceptance checks. Intermediate remains unavailable.
