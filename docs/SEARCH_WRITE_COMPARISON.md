# Search during sustained indexing

This comparison for [#193](https://github.com/teav-lagrange/ZotSeek-Core/issues/193) asks whether a 60 ms vector load can finish against a single index revision while the writer keeps committing. The schedule uses virtual milliseconds. The transactions, score calculations, passage lookups and consistency checks run against an in-memory SQLite database.

Run the standalone model from the repository root with Node 22.13 or later. These results used Node 26.15.1.

```sh
node scripts/bench-search-writes.mjs
```

## Results

Pausing writes during each load completed all 45 requests in 60 ms each. Retrying once after a batch without pausing writes completed 15 of 45. With commits every 50 or 25 ms, every 60 ms load crossed a revision boundary, including every retry. Protecting only the retry completed all 45 requests, with a maximum elapsed time of 198 ms.

All times are in milliseconds. Latency includes the time to a terminal failure. A dash indicates a control with no searches. **Progress** counts commits by 3,161 ms, the last request's deadline. **Gap** is the longest time between consecutive commits, including the wait for the first commit. **Slowdown** compares the time to finish all 150 commits against the matching control.

| Write interval | Policy | Success / 15 | Stale loads rejected | Median | Max | Writer time | Slowdown | Progress | Gap |
|---:|:---|---:|---:|---:|---:|---:|---:|---:|---:|
| 80 | No search | — | 0 | — | — | 12,000 | 0% | 39 | 80 |
| 80 | Pause | 15 | 0 | 60 | 60 | 12,701 | 5.84% | 30 | 131 |
| 80 | Retry | 15 | 10 | 161 | 198 | 12,000 | 0% | 39 | 80 |
| 80 | Pause on retry | 15 | 10 | 161 | 198 | 12,000 | 0% | 39 | 80 |
| 50 | No search | — | 0 | — | — | 7,500 | 0% | 63 | 50 |
| 50 | Pause | 15 | 0 | 60 | 60 | 7,671 | 2.28% | 59 | 67 |
| 50 | Retry | 0 | 30 | 148 | 170 | 7,500 | 0% | 63 | 50 |
| 50 | Pause on retry | 15 | 15 | 146 | 153 | 7,650 | 2.00% | 60 | 60 |
| 25 | No search | — | 0 | — | — | 3,750 | 0% | 126 | 25 |
| 25 | Pause | 15 | 0 | 60 | 60 | 4,296 | 14.56% | 104 | 67 |
| 25 | Retry | 0 | 30 | 132 | 145 | 3,750 | 0% | 126 | 25 |
| 25 | Pause on retry | 15 | 15 | 128 | 145 | 4,275 | 14.00% | 105 | 60 |

Pausing only on retry kept the longest commit gap at or below 80 ms and avoided all writer delay at the slowest cadence. At the fastest cadence it saved just 21 ms of writer time over pausing immediately. The retry also repeated the vector read and increased median request latency from 60 to 128 ms.

## Protocol

- Each run starts with the same 16 synthetic papers. Each transaction updates both vector coordinates, the passage and its revision for every paper. Two alternating unit queries rank papers by dot product. The winning paper changes with each commit.
- The writer prepares a batch in 80, 50 or 25 ms, then commits. It starts preparing the next batch from the actual commit time. A pause postpones a due commit until the read finishes. It does not stop batch preparation.
- The 15 requests arrive at `7 + 211 × i` ms for `i = 0…14`. This spaces requests beyond the 200 ms deadline and varies their phase relative to all three writer cadences. The writer remains active throughout the request window.
- **Pause** protects the first load. **Retry** starts unprotected and, on conflict, retries once immediately after the next batch commits. **Pause on retry** follows the same schedule but protects that second load. A second conflict ends the request. The bound is two 60 ms loads and at most one 80 ms wait.
- At equal timestamps, a due commit runs before a new request or an unprotected result check. A protected read publishes before its deferred commit. The model holds no SQLite transaction open across the simulated delay.
- Each attempt reads the candidate vectors, advances the virtual clock and retrieves the winning passage. A revision mismatch rejects that attempt. Assertions independently check the expected score, paper and passage revision for every returned result. No mixed result passed. All twelve runs completed all 150 commits and passed SQLite `quick_check`.

The figures depend on this arrival schedule, especially when postponing a commit shifts the subsequent batches. They measure scheduling costs under controlled contention. The model excludes concurrent readers, warm-cache hits, variable batch duration, transport and UI overhead, cancellation and Zotero's own scheduling. Production behavior needs separate checks in the plugin.

## Decision

Use an optimistic read first. If it overlaps an index change, retry the complete request against one revision. Give the retry a short interval during which new writes wait outside SQLite. This keeps the ordinary path free of writer delays. An unprotected retry cannot make progress when every load spans a commit. Pausing every read would also delay batches that could have completed without contention.

In the plugin, a retry waits for an outstanding transaction to commit or roll back. It can start immediately if that transaction already ended. Concurrent retries share the same 200 ms maximum pause. A queued writer gets the next turn. External invalidations remain effective during a pause, so a reader still validates the revision before returning. The simulation compares the scheduling policies. Its virtual times are not measurements of Zotero latency.
