# Indexing commands and retries

These target rules accompany the [indexing specification](README.md) and [case matrix](matrix.json). The alpha-10 [integration replay](activation.md) covers Summary and Full text. Intermediate remains reserved.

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

In T117, [Repair](repair.md) can target Full text while preferences specify Summary. Choosing that target records no success. Confirm either the selected items or the accessible index for the active model. On resume, confirm the saved mode, model, notes and scope again. Recheck access and permission to read notes. Suspend unauthorized work.

## Reducing scope

A preference change alone deletes nothing. Immediately filter out-of-scope passages from search and `searchable`, even before confirmation. Evaluate coverage for the requested configuration.

Compare stored passages for this item and model with the requested source types. If nothing would be removed, proceed. Otherwise, list the affected types and require confirmation. Automatic indexing defers only that item and reports the pending decision. Deferral preserves existing flags without setting either one.

For example, switching from Summary with notes to Full text without notes adds snapshots and PDFs. Stored note passages still require removal approval.

After confirmation, remove only excluded passages and set `needs_update` only on configurations that lost required passages, in one transaction. Preserve earlier successes, incidents, other models and Zotero files. The reduction triggers no immediate retry. A confirmed source deletion is a separate event.

## v33 baseline

On [alpha-9](https://github.com/teav-lagrange/ZotSeek-Core/tree/v2.1.0-alpha-9), turning notes off kept existing note passages searchable. The automatic path waited for PDFs. Repair inferred the previous scope. See the [source replay](baseline.md).
