# Indexing commands and retries

These target rules accompany the [indexing specification](README.md) and [case matrix](matrix.json). ZotSeek-Core 2.1.0-alpha-9 still uses SQLite v33.

## Notifications and retries (A4)

Set `needs_update` on every affected existing configuration, even when automatic indexing is off. Title or abstract changes affect all modes. HTML snapshots affect Intermediate and Full text. PDFs affect Full text. Child notes affect only configurations that include them. A notification alone establishes neither an attempt nor a read failure.

When automation is enabled, group notifications for the same change and allow one automatic attempt per affected item and selected request. Keep any newer change pending at commit (T88). Process items without PDFs too.

After failure, set or retain `needs_retry`. Neither startup nor this flag schedules another attempt. A relevant change, an observed return of a file or a manual Update or Repair permits a fresh read of the entire request. A PDF may return silently with unchanged size and timestamp. Use a targeted retry in that case (T93–T95).

## Choosing a request (A8)

Fix the model, item selection, mode, child-note setting and limits when the pass starts.

| Command | Request |
| --- | --- |
| Index, Update, automatic indexing | Current preferences |
| Complete a model | Current preferences for the target model |
| Repair | Explicitly confirmed configuration |
| Rebuild | Current preferences for the replacement content. Confirm a global rebuild separately. |

In T117, Repair can target Full text while preferences specify Summary. Choosing that target records no success. On resumption, recover the original request or ask for confirmation. Recheck access and permission to read notes. Suspend unauthorized work.

## Reducing scope

A preference change alone deletes nothing. Immediately filter out-of-scope passages from search and `searchable`, even before confirmation. Evaluate coverage for the requested configuration.

Compare stored passages for this item and model with the requested source types. If nothing would be removed, proceed. Otherwise, list the affected types and require confirmation. Automatic indexing defers only that item and reports the pending decision. Deferral preserves existing flags without setting either one.

For example, switching from Summary with notes to Full text without notes adds snapshots and PDFs. Stored note passages still require removal approval.

After confirmation, remove only excluded passages and set `needs_update` only on configurations that lost required passages, in one transaction. Preserve earlier successes, incidents, other models and Zotero files. The reduction triggers no immediate retry. A confirmed source deletion is a separate event.

## v33 baseline

In v33, [turning notes off](../USER_GUIDE.md#include-child-notes) keeps existing note passages searchable. The [PDF timers](../../src/core/auto-index-manager.ts#L393-L434) wait for attachments. [Repair](../../src/core/index-repair.ts#L112-L159) infers scope from stored passages. A [global rebuild](../../src/core/indexing-engine.ts#L203-L217) clears [index data for every model](../../src/core/vector-store-sqlite.ts#L1646-L1656).
