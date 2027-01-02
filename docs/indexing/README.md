# Indexing an item in ZotSeek-Core

**Target behavior · Matrix v0.8 · 2027-01-02**

[Alpha-10 XPI acceptance](alpha-10-acceptance.md) · [Commands and retries](operations.md) · [Counts and client compatibility](status.md) · [Functional matrix](matrix.json) · [Case list](cases.csv) · [Alpha-9 baseline and replay](baseline.md)

The [alpha-10 pipeline](../../src/core/indexing-v34.ts) implements [source processing](https://github.com/teav-lagrange/ZotSeek-Core/issues/219) on [SQLite v34](../database/v34.md). It supports Summary and Full text with optional child notes. The matrix also specifies Intermediate and the [status display](https://github.com/teav-lagrange/ZotSeek-Core/issues/223). [Executable matrix expectations](../../test/indexing-matrix.test.ts) and [writer tests](../../test/indexing-v34.test.ts) cover different layers. See the [integration replay](activation.md) for what the XPI exercises.

## A changed PDF and a successful repair

**D09 · ZotSeek-Core · Matrix v0.8 · 2027-01-02**

A full-text request previously succeeded. Zotero reports that an attached PDF changed. Core discovers the read failure during Update and verifies recovery during Repair. The existing passages remain searchable in this example.

```mermaid
sequenceDiagram
    accTitle: D09 · From a changed PDF to repair · ZotSeek-Core · v0.8 · 2027-01-02
    accDescr: Zotero reports a change. Core keeps verified passages during a failed update and confirms a successful repair.
    autonumber
    participant Z as Zotero
    participant C as ZotSeek-Core
    participant I as Local index
    participant V as Status column
    Note over Z,V: Model A · Full text without notes · N3 ✓
    Z->>C: T06 · Attached PDF changed
    C->>I: Set needs_update for affected configurations
    Note over C,I: Keep verified passages
    I-->>C: H=1, U=1, R=0, P=1
    C-->>V: N6 ↻ · Update needed
    Note over C: T07 · Update cannot reread the PDF
    C->>I: Set needs_retry and preserve last success
    Note over C,I: Keep the old text searchable
    I-->>C: H=1, U=1, R=1, P=1
    C-->>V: N7 ⚠︎ · Refresh failed
    Note over C: T08 · Repair verifies every requested source
    C->>I: Commit passages, indexed_at and content_hash
    Note over C,I: No concurrent change in this case
    I-->>C: H=1, U=0, R=0, P=1
    C-->>V: N3 ✓ · Request satisfied
```

**H** means a previous success for this exact request, **U** a pending update, **R** an unresolved incident and **P** at least one searchable passage. At T07 the incident takes precedence over the pending update. The previous success date and fingerprint remain intact. At T08 Core clears both flags after checking the whole request. A newer change would remain pending (T88).

## Item states

**D01 · ZotSeek-Core · Matrix v0.8 · 2027-01-02**

The [Zotero column](../USER_GUIDE.md#indexing-status-column) uses ◌ for incomplete first coverage and distinguishes two reasons for ⚠︎. The diagram shows selected transitions. Removing the exclusion tag reveals the underlying state. T10 returns to ✓ because nothing changed during exclusion. See T52, T54 and T55 for other outcomes.

```mermaid
stateDiagram-v2
    accTitle: D01 · Item states · ZotSeek-Core · v0.8 · 2027-01-02
    accDescr: Initial reads may succeed, fail, produce partial text, hit a limit or verify an empty request. A later update can fail and recover.
    direction TB
    state "N0 blank · Not yet indexed" as N0
    state "N1 ⚠︎ · Initial indexing failed" as N1
    state "N2 ◌ · First coverage incomplete" as N2
    state "N3 ✓ · Request satisfied" as N3
    state "N4 ◐ · Configured limit reached" as N4
    state "N5 blank · Verified empty" as N5
    state "N6 ↻ · Update needed" as N6
    state "N7 ⚠︎ · Refresh failed" as N7
    state "N8 ⊘ · Excluded" as N8
    N0 --> N3 : T01 · Indexing succeeds
    N0 --> N1 : T02 · Total failure
    N0 --> N2 : T03 · Partial failure
    N2 --> N3 : T05 · Retry succeeds
    N3 --> N6 : T06 · PDF changes
    N6 --> N7 : T07 · Reread fails
    N7 --> N3 : T08 · Repair succeeds
    N3 --> N8 : T09 · Exclusion tag added
    N8 --> N3 : T10 · Exclusion tag removed
    N0 --> N4 : T11 · Passage limit only
    N0 --> N5 : T12 · Empty read confirmed
  classDef ok fill:#dff4e8,stroke:#388267,color:#095341,stroke-width:1.3px
  classDef warn fill:#ffeee7,stroke:#bc593c,color:#90321c,stroke-width:1.3px
  classDef part fill:#fff3cd,stroke:#cc912c,color:#764708,stroke-width:1.3px
  classDef fresh fill:#e5f1ff,stroke:#4983bd,color:#154c7d,stroke-width:1.3px
  classDef calm fill:#eef1f6,stroke:#8da2b5,color:#30485e,stroke-width:1.3px
  classDef limit fill:#f0e9fb,stroke:#9072b7,color:#60358c,stroke-width:1.3px
  class N0 calm
  class N1 warn
  class N2 part
  class N3 ok
  class N4 limit
  class N5 calm
  class N6 fresh
  class N7 warn
  class N8 calm
```

| State | Cell | Meaning | Accessible description |
| --- | --- | --- | --- |
| N0 | Blank | Not yet indexed | Core has no indexing result or known incident for this request. |
| N1 | ⚠︎ | Initial indexing failed | No searchable passages are available. Retry indexing. |
| N2 | ◌ | First coverage incomplete | Some passages are searchable. Initial coverage remains incomplete. |
| N3 | ✓ | Request satisfied | Core processed the full request without truncation. |
| N4 | ◐ | Configured limit reached | A configured limit shortened the text. Raise the limit and repair if needed. |
| N5 | Blank | Verified empty | Core completed the read and verified that the request has no usable text. |
| N6 | ↻ | Update needed | A relevant change or a wider request needs processing. |
| N7 | ⚠︎ | Refresh failed | The last refresh failed after earlier coverage. Check which passages remain searchable. |
| N8 | ⊘ | Excluded | The exclusion tag suspends indexing. Existing passages may remain searchable. |

Keep the cells for N0 and N5 empty. Expose distinct tooltips and accessible labels for them and for the two warnings. Exclusion hides the diagnostic and preserves verified passages. The [counts and access rules](status.md) distinguish an exclusion tag from a book filter.

## What a request covers

Identify the parent by **library key and item key**. Evaluate success separately for each **embedding model, mode and child-note setting**. A and B in the case list denote different models. For instance, `A:T-` means model A in Full text mode without notes.

Alpha-10 targets **Summary** (`R-`, `R+`) and **Full text** (`T-`, `T+`) in a dedicated test profile. The schema and matrix also describe Intermediate (`I-`, `I+`) for a later release.

The summary combines title and abstract into one source. The example uses one summary, two HTML snapshots, three PDFs including supplements and four child notes.

| Code | Mode | Requested sources | Example count |
| --- | --- | --- | --- |
| R- | abstract | Summary | 1 |
| R+ | abstract | Summary, all child notes | 5 |
| I- | intermediate | Summary, all HTML snapshots | 3 |
| I+ | intermediate | Summary, all HTML snapshots, all child notes | 7 |
| T- | full | Summary, all HTML snapshots, all PDFs | 6 |
| T+ | full | Summary, all HTML snapshots, all PDFs, all child notes | 10 |

A missing attachment type is harmless. An attached source that Core cannot read remains outstanding. EPUB files and standalone notes are outside the request. Use these counts to check the inventory. Do not compute a source completion ratio.

The [alpha-9 baseline](baseline.md) used the first readable PDF. The [active reader](../../src/core/sources-v34.ts) reads and splits each attachment separately, including cached text. Preserve the attachment or note key and any verified physical page links. A supplement cannot stand in for the main PDF.

### First coverage and refresh

A first extension with real work starts at ↻. The earlier success belongs to the narrower request. In this example a failed PDF leaves the summary searchable.

| Case | Event | Before | After | Check |
| --- | --- | --- | --- | --- |
| T35 | Summary to full text | N3 ✓ | N6 ↻ | Preserve the summary history. Do not invent a success timestamp for the new configuration. |
| T36 | Unreadable PDF on first pass | N6 ↻ | N2 ◌ | A previous success in another mode does not trigger N7. |
| T04 | No progress | N2 ◌ | N2 ◌ | Another attempt alone cannot turn N2 into N7. |
| T05 | Retry succeeds | N2 ◌ | N3 ✓ | Check the attachment key and page, then repeat the pass with no changes. |
| T30 | Repair fails | N3 ✓ | N7 ⚠︎ | Allow the check even when metadata has not changed. |

The same rule applies when adding HTML snapshots or enabling child notes. Adding a PDF within an already covered Full text request is a refresh (T38). Switching models selects the other model’s history.

### Handling the next pass

- **Equivalent requests (A2).** If a setting leaves the actual sources unchanged, keep the old result for the verified request only (T99, T100). At the next pass check identities, freshness, model compatibility and incidents. If the requests are equivalent and the passages, links and vectors are valid, record only the new configuration’s verification time, fingerprint and status (T98). Preserve a verified limit or empty outcome where applicable. Otherwise recheck the full request.
- **Partial reads (A3).** On first coverage keep reliable passages and add verified progress. If any requested source fails or remains uncertain during a refresh, keep the previous content and defer the entire item. For example, an unreadable child note prevents a changed title from replacing the indexed title. Reread all requested sources on the next [eligible pass](operations.md#notifications-and-retries-a4) (T101). A confirmed removal still takes effect (T77). Never transfer passages to a replacement key. The [shared data model](../database/v34.md#what-changes-from-v33) has no historical copy per configuration.
- **Verified emptiness (A5).** An empty cache or an unexplained blank reread of a previously readable file leaves an incident. A confirmed blank PDF with a useful summary gives S5 for that source and N3 for the item (T69). N5 requires a verified empty read of the entire request.

The source outcomes below describe a single pass. Keep no persistent per-source diagnostic or attempt log.

| Code | Source outcome | Code | Source outcome |
| --- | --- | --- | --- |
| S0 | Pending | S5 | ∅ Verified empty |
| S1 | ⚠︎ Failed without passages | S6 | ↻ Recheck needed |
| S2 | ◌ First partial read | S7 | ⚠︎ Reread failed |
| S3 | ✓ Processed | S8 | – Outside request |
| S4 | ◐ Limited | S9 | × Removal confirmed |

See [notifications, retries and confirmed reductions](operations.md) for A4 and A8, and [access and statistics](status.md) for A6 and A7.

### When can Core skip a write?

In v34, only `item_models` stores `content_hash`. It describes the last successful read of the exact request. Keep both `indexed_at` and `content_hash` NULL until the first success. Write the date and a nonempty fingerprint together on success, even for a limited or verified empty read. A failed attempt or invalidation preserves both. Record an incident in `needs_retry` and a pending change in `needs_update`. Both can be set.

On an ordinary pass, **skip the item only when all three conditions hold**.

1. The fingerprint matches the last success for this exact request.
2. Both `needs_update` and `needs_retry` are clear.
3. At least one passage is present for this item, model and requested scope.

Otherwise, reindex the whole item on the next eligible pass. This check does not inspect individual passages, links or vectors. If one passage disappears while others remain, only **Repair** detects the loss when the other conditions still hold. Repair always rereads the full request.

Include the full title and abstract in the fingerprint. Order sources by type and child key. Include those identifiers, passage text and verified locations. Preserve passage order and duplicates within each source.

| Case | Expected behavior |
| --- | --- |
| T21 · Limit raised | Keep ◐. Raising a limit alone sets no update flag. Run [Repair](../USER_GUIDE.md#indexing-status-column) to read more text. |
| T92, T128 · Unchanged inputs | With a matching fingerprint, no pending update or retry and at least one passage, skip embedding and writing. Keep the success date. Reordering attachments alone leaves the fingerprint unchanged. |
| T96 · Missing passages | Repair rereads the full request even if the fingerprint matches. Restore missing passages and verify vectors and links. |
| T98 · Equivalent request | Reuse valid passages and vectors. Record the new configuration’s own result after verification. |

**Max chunks per paper** and **Max tokens per chunk** control how much text Core indexes. Exclude these settings from the fingerprint and the unchanged-item check. If a new read adds passages, their text changes the fingerprint. Automatic detection of limit changes is deferred to a future version.

When a pass resolves a pending update or retry without changing the passages, record the configuration result and preserve any newer notification (T88).

### When to retry or wait

If the content is uncertain, reread **all requested sources for the item** on the next [eligible pass](operations.md#notifications-and-retries-a4). If the parent identity is uncertain, wait for Zotero to resolve it before changing the index. Neither an incident nor a restart triggers a retry loop.

| Case | What Core should do |
| --- | --- |
| T88 · Change during a pass | Commit the version read. Keep ↻ for the newer change. |
| T89, T90 · Cancellation or write conflict | Roll back only the uncommitted batch. Keep earlier commits, reload the cache and preserve the pending update (↻) or incident (⚠︎). |
| T91, T119 · No first attempt | If the user cancels before work starts or automation is off, leave the new item blank (N0). Create no attempt row. |
| T104, T109 · Child sources | Show status only on the parent. After confirmed deletion of one note, remove its passages and reindex the remaining request with the surviving note’s key. |
| T110, T111 · Removal or restoration | Recheck the library and item keys before deleting. Permanent removal clears the parent’s index data across models. Restoration cancels cleanup. Keep ✓ if current, or use ↻ if the content needs verification. |
| T118 · Partial automatic first pass | Keep the summary searchable when the requested PDF fails. Show ◌ and keep the retry pending. |
| T120 · Library Update | Record success only for the request processed. Preserve incidents for other items, models and configurations. |

## Reading the matrix

[Matrix JSON](matrix.json) defines the decisions, facts, profiles, effects, ordered rules and cases. [CSV](cases.csv) lists the same 128 cases in 17 groups. **127 cases are agreed and one is rejected.** No proposals remain. T102 shows why the symbol alone is insufficient. It produces the same warning as T101 but incorrectly saves a changed summary while a required note is unreadable.

1. Read `initial_state` from `initial_profile`. Select the `target_profile` of the effective request. Changing the view transfers no success.
2. Apply the effect’s `set` fields to that target. Preserve omitted facts. During exclusion skip the effects listed in `blocked_effects_when_excluded`.
3. Take the first matching rule. All conditions on a row must hold. A list of contexts accepts any listed value.
4. Verify the effect’s `action` and the case’s `check` separately. T04 and T65 both end at ◌, but only T65 adds a recovered page. Compare text, vectors, keys and physical page links as well as flags.

In the [v34 configuration table](../schema/v34.sql#L66-L96), a failed attempt still gets a row. **H** comes from `indexed_at`, **U** from `needs_update`, **R** from `needs_retry` and **L** from `was_truncated`. A verified empty read and a successful read limited only by a configured cap both count as successes.

**X** indicates exclusion, **K** sufficient historical evidence, **E** real work added before a first attempt, **P** searchable passages and **V** a verified empty read of the entire request. Core derives these facts from context and available evidence. These facts require no additional columns in v34.

| Rule | All required conditions | Result |
| --- | --- | --- |
| P01 | Context is child or removed or access lost | OUT |
| P02 | Context is loading or unresolved | WAIT |
| P03 | `X=1` | N8 ⊘ |
| P04 | `K=0` | UNKNOWN |
| P05 | `R=1` and `H=1` | N7 ⚠︎ |
| P06 | `R=1` and `H=0` and `P=1` | N2 ◌ |
| P07 | `R=1` and `H=0` and `P=0` | N1 ⚠︎ |
| P08 | `U=1` | N6 ↻ |
| P09 | `E=1` | N6 ↻ |
| P10 | `H=1` and `V=1` and `P=0` and `L=0` | N5 blank |
| P11 | `H=1` and `P=1` and `L=1` and `V=0` | N4 ◐ |
| P12 | `H=1` and `P=1` and `L=0` and `V=0` | N3 ✓ |
| P13 | `H=0` and `P=0` and `V=0` and `L=0` | N0 blank |
| P14 | Otherwise | UNKNOWN |

OUT, WAIT and UNKNOWN are internal results with no new column symbols. After restart, a date, a fingerprint and zero passages cannot distinguish lost content (T113) from a verified empty read (T124). Without evidence, use UNKNOWN, preserve the last success and recheck the full request on the next useful pass. [#226](https://github.com/teav-lagrange/ZotSeek-Core/issues/226) tracks v34 storage.

## Native verification and maintenance

Use the [alpha-9 v33 observations and replay plan](baseline.md) for the four supported configurations in [alpha-10 acceptance](https://github.com/teav-lagrange/ZotSeek-Core/issues/276). Repeat after restart and one unchanged pass. Check the new counts in Zotero and preserve existing client behavior. For [alpha-11](https://github.com/teav-lagrange/ZotSeek-Core/issues/233), use the [status and client replay](status-replay.md) to compare the same scope in search, Find Similar, JavaScript, REST and MCP. Keep alpha-8 as a separate historical comparison.

When a decision changes, update the matrix first. Keep case IDs stable. Export the case fields in CSV header order, joining issue numbers with a comma and space. Check the rule and outcome for each case, then compare the `views` lists and `first_full_text_example` with the diagrams and walkthrough. Keep the matrix revision and date aligned.
