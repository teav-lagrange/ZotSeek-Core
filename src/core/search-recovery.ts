import { sourceFilter } from './index-settings';
import { getString } from '../utils/locale';
import { getActiveModelId } from './model-registry';
import { checkGeneration, IndexChangedError, indexGeneration, pauseWrites, SearchIndexError } from './index-revision';
import { withSearchAccess } from './search-activity';

export interface SearchControl {
  signal?: AbortSignal;
  onRetry?: () => void;
}

/** Query vectors are model-specific but independent of the index revision. */
export type QueryVectorProvider = (query: string, embed: () => Promise<Float32Array>) => Promise<Float32Array>;

class SearchBusyError extends SearchIndexError {
  name = 'SearchBusyError';
  constructor() { super(getString('search-indexBusy')); }
}

const RECOVERY_MS = 2000;

/** Validate the whole response, including every input box, source passage and
 * lexical backfill. Wait outside maintenance admission between attempts. */
export async function withConsistentSearch<T>(
  { signal, onRetry }: SearchControl,
  run: (vectors: QueryVectorProvider) => Promise<T>,
  keywordOnly = false,
): Promise<T> {
  const index = indexGeneration();
  const vectors = new Map<string, Promise<Float32Array>>();
  const filter = keywordOnly ? undefined : sourceFilter();
  const model = keywordOnly ? undefined : getActiveModelId();
  let deadline = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resumeWrites: (() => void) | undefined;
  let interrupt!: (reason: Error) => void;
  const stopped = new Promise<never>((_, reject) => { interrupt = reject; });
  const cancelled = () => Object.assign(new Error('Search cancelled'), { name: 'AbortError' });
  const abort = () => interrupt(cancelled());
  function checkRequest() {
    if (signal?.aborted) throw cancelled();
    if (Date.now() >= deadline) throw new SearchBusyError();
    if (!keywordOnly && filter !== sourceFilter()) {
      throw new SearchIndexError('Indexing scope changed during search. Please retry.');
    }
    if (!keywordOnly && model !== getActiveModelId()) {
      throw new SearchIndexError('Model changed during search. Please retry.');
    }
  }

  signal?.addEventListener('abort', abort, { once: true });
  try {
    let conflicts = 0;
    for (;;) {
      checkRequest();
      try {
        const attempt = withSearchAccess(async () => {
          checkRequest();
          const initial = index.value;
          if (conflicts) resumeWrites = pauseWrites(index);
          // A cold query can take longer than the entire retry budget. Let
          // indexing proceed until the first input is ready to read vectors.
          // Similar-item searches read their source immediately instead.
          let revision: number | undefined;
          const result = await run(async (query, embed) => {
            const vector = vectors.get(query) ?? embed();
            vectors.set(query, vector);
            const value = await vector;
            checkRequest();
            revision ??= index.value;
            checkGeneration(index, revision);
            return value;
          });
          checkRequest();
          if (!keywordOnly) checkGeneration(index, revision ?? initial);
          return result;
        });
        return await Promise.race([attempt, stopped]);
      } catch (error) {
        if (!(error instanceof IndexChangedError)) throw error;
      } finally {
        resumeWrites?.();
        resumeWrites = undefined;
      }

      if (++conflicts === 1) {
        deadline = Date.now() + RECOVERY_MS;
        timer = setTimeout(() => interrupt(new SearchBusyError()), RECOVERY_MS);
        onRetry?.();
      }
      checkRequest();
      // A store may invalidate independently of a batch, even during a pause.
      // Yield between repeated conflicts so cancellation and writers can run.
      if (index.writers) await Promise.race([index.writers.done, stopped]);
      else if (conflicts > 1) {
        const delay = new Promise<void>(resolve => setTimeout(resolve, Math.min(50, conflicts * 5)));
        await Promise.race([delay, stopped]);
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
