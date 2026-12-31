/** All stores attached to Zotero's connection share these short-lived barriers.
 * No host callbacks or data rows are retained after a group finishes. */
declare const Zotero: any;

interface Group {
  count: number;
  done: Promise<void>;
  release(): void;
}

export interface IndexGeneration {
  value: number;
  writers?: Group;
  pause?: Group;
  accessing?: Group;
  changing?: Promise<void>;
  checking?: Promise<void>;
  /** SQLite may keep a rejected file attached until the host transaction ends. */
  rejected?: { message: string };
}

/**
 * Share one generation across stores on this connection. Its value counts
 * cache invalidations, including those after a transaction rolls back.
 */
export function indexGeneration(): IndexGeneration {
  return (Zotero.zotseekIndexGeneration ??= { value: 0 });
}

export class SearchIndexError extends Error {}

/** Only a revision conflict is retryable. Never disguise a model or DB failure. */
export class IndexChangedError extends SearchIndexError {
  constructor() { super('Index changed during search.'); }
}

export function checkGeneration(index: IndexGeneration, expected: number): void {
  // While paused, new writers have announced themselves but cannot enter SQLite.
  if (index.value !== expected || (index.writers && !index.pause)) throw new IndexChangedError();
}

function group(): Group {
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  return { count: 0, done, release };
}

/** Protect the SQL operation itself, including any lazy reconnect. A readiness
 * check alone leaves a gap before the query is submitted to Zotero. */
export async function useAttachment<T>(
  index: IndexGeneration, work: () => Promise<T>, source: 'query' | 'onConnect' = 'query',
): Promise<T> {
  // A reconnect callback can run inside an already admitted query. Count
  // it in that group even when maintenance has started waiting for it.
  while (index.changing && !(source === 'onConnect' && index.accessing)) await index.changing;
  const users = index.accessing ??= group();
  users.count++;
  try {
    return await work();
  } finally {
    if (--users.count === 0) {
      index.accessing = undefined;
      users.release();
    }
  }
}

/** Close admission before draining existing SQL. Hold it from before VACUUM
 * until the replacement (or the original on failure) has been validated.
 * Waiters retry their own operations even if the change itself failed. */
export async function changeAttachment<T>(index: IndexGeneration, work: () => Promise<T>): Promise<T> {
  while (index.changing) await index.changing;
  const barrier = group();
  index.changing = barrier.done;
  try {
    if (index.accessing) await index.accessing.done;
    return await work();
  } finally {
    index.changing = undefined;
    barrier.release();
  }
}

/** Announce the write before entering Zotero. Its shared connection can expose
 * uncommitted changes to queryAsync. Never wait from inside a transaction. */
export async function withIndexWrite(index: IndexGeneration, write: () => Promise<void>): Promise<void> {
  const writers = index.writers ??= group();
  writers.count++;
  try {
    if (index.pause) await index.pause.done;
    await write();
  } finally {
    if (--writers.count === 0) {
      index.writers = undefined;
      writers.release();
    }
  }
}

/** Protect a retry. Additional readers cannot extend a pause
 * or pass a queued writer. Expiry releases the writer, not the revision check. */
export function pauseWrites(index: IndexGeneration): () => void {
  if (index.writers) throw new IndexChangedError();
  if (!index.pause) {
    const barrier = group();
    const pause: Group = {
      ...barrier,
      release() {
        if (index.pause !== pause) return;
        clearTimeout(timer);
        index.pause = undefined;
        barrier.release();
      },
    };
    index.pause = pause;
    const timer = setTimeout(() => pause.release(), 200);
  }
  const pause = index.pause;
  pause.count++;
  return () => {
    if (--pause.count === 0) pause.release();
  };
}
