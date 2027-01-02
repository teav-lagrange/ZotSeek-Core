# Two v33 stores sharing an attachment check

[Issue #217](https://github.com/teav-lagrange/ZotSeek-Core/issues/217) ·
[v34 storage review #228](https://github.com/teav-lagrange/ZotSeek-Core/issues/228)

The [Node test](../../test/index-attachment-overlap.test.ts) forces an overlap
on the [v33 store](../../src/core/vector-store-sqlite.ts) using SQLite on disk
and a simulated Zotero connection. No supported Zotero 11 action has been
shown to produce this sequence. The v34 store uses a dedicated connection.

## Reproduce the overlap

Run `npm test -- index-attachment-overlap`. Each test has a three-second
timeout. A timeout fails the test.

1. Open A and B against the same index and verify that B can read a saved item.
2. Detach the file and pause A at `PRAGMA database_list`. Admit B and check
   that both readers share the pending probe.
3. Begin shutting down A, release the probe and record each result separately.
4. Retry with B if still open. Count probes and `ATTACH` attempts through
   final shutdown, including detach checks. Exclude fixture setup.

At [af05e79](https://github.com/teav-lagrange/ZotSeek-Core/commit/af05e7904e208e3d6b006161836945ba718b8ffe),
both initial reads reported `ZotSeek store has shut down`. The shared probe
tries to reconnect through A after A has stopped accepting work. The test
also accepts B succeeding on its initial read of a valid file.

| Case | Probes / attempts after shutdown | Final probes / attempts | Outcome |
| --- | --- | --- | --- |
| B remains open | 2 / 0 | 9 / 1 | Two retries shared one attach. B wrote and read another item. A second connection saw both items and passed `quick_check`. |
| Owner changed | 2 / 0 | 10 / 2 | B rejected the next read and write. The file stayed byte-identical. |
| Both closed | 3 / 0 | 3 / 0 | B refused further work. The file stayed detached and byte-identical. |

## Transaction re-entry

The fourth test holds a write behind a host transaction. B starts detaching
and waits for the admitted write. A new read then waits for the detach.
Awaiting that read inside the host transaction would prevent the write from
starting. The test verifies the blocked read, ends the host transaction,
releases the writer and checks the owner after reconnection.

Keep store calls outside host transactions that could block a pending write.
The [collection export callbacks](../../src/ui/collection-export.ts) perform
collection operations only. The existing [attachment tests](../../test/index-attachment.test.ts)
also exercise deferred release of a rejected file after commit and rollback.
