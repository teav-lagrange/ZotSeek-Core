/**
 * How many searches are running right now.
 *
 * Idle compaction takes zotseek.sqlite through DETACH -> move -> ATTACH, which
 * pulls the schema out from under anything mid-query. Bulk indexing was already
 * guarded by a flag on the plugin; searching was not, because the idle observer
 * only fires after 300 seconds without user input and someone searching in the
 * dialog is by definition typing. The MCP/REST server breaks that assumption:
 * an agent can search while the user is away from the machine.
 *
 * A counter rather than a boolean, because the server can be answering an agent
 * while the user searches in the dialog, and the first one to finish must not
 * clear the other's flag.
 *
 * Module-level rather than a class member on purpose: several unrelated call
 * sites need it, and module scope is the reliable shape under the esbuild IIFE
 * bundle (see CLAUDE.md, pitfall #6).
 */

let inFlight = 0;
let idle: (() => void) | undefined;
let maintenance: Promise<void> | undefined;

/** Admit concurrent requests, except during model replacement or database maintenance.
 * Only the outer request waits. An active search may still enter nested scoring
 * operations while maintenance is waiting for that search to finish.
 */
export async function withSearchAccess<T>(fn: () => Promise<T>): Promise<T> {
  while (maintenance) await maintenance;
  return trackSearch(fn);
}

/** Wait for admitted searches, then keep new ones out until the operation ends. */
export async function withSearchPaused<T>(fn: () => Promise<T>): Promise<T> {
  while (maintenance) await maintenance;
  let release!: () => void;
  maintenance = new Promise<void>(resolve => { release = resolve; });
  try {
    if (inFlight) await new Promise<void>(resolve => { idle = resolve; });
    return await fn();
  } finally {
    maintenance = undefined;
    release();
  }
}

/** True while at least one search is running. */
export function isSearchInProgress(): boolean {
  return inFlight > 0;
}

/**
 * Run a search with the in-flight count held up for its duration. The count is
 * released even when the search throws: a leaked count would block automatic
 * compaction for the rest of the session.
 */
export async function trackSearch<T>(fn: () => Promise<T>): Promise<T> {
  inFlight++;
  try {
    return await fn();
  } finally {
    if (--inFlight === 0 && idle) {
      idle();
      idle = undefined;
    }
  }
}

/** Test-only: drop any leaked count between cases. */
export function __resetSearchActivity(): void {
  inFlight = 0;
}
