import type { IVectorStore } from './storage-factory';
import type { Logger } from '../utils/logger';
import { getZotero } from '../utils/zotero-helper';

export interface IndexStatistics {
  scopeComplete: boolean;
  indexedPapers: number;
  totalChunks: number;
  avgChunksPerPaper: number;
  modelId: string;
  storageSize: string;
  databasePath: string;
  lastIndexed: string;
  lastIndexDuration?: string;
  indexedWithMode?: string;
}

type Log = Pick<Logger, 'debug' | 'error' | 'warn'>;
type StatsStore = Pick<IVectorStore, 'getMetadata' | 'getDatabasePath' | 'getStats'>;

export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  } else if (ms < 60000) {
    return `${(ms / 1000).toFixed(1)}s`;
  } else if (ms < 3600000) {
    const minutes = Math.floor(ms / 60000);
    const seconds = Math.round((ms % 60000) / 1000);
    return `${minutes}m ${seconds}s`;
  } else {
    const hours = Math.floor(ms / 3600000);
    const minutes = Math.round((ms % 3600000) / 60000);
    return `${hours}h ${minutes}m`;
  }
}

function storageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function databasePath(store?: StatsStore): string {
  try {
    if (store?.getDatabasePath) return store.getDatabasePath();
    const dir = getZotero()?.DataDirectory?.dir;
    if (dir) return dir + '/zotseek-core.sqlite';
  } catch { /* The data directory can be unavailable during startup. */ }
  return '-';
}

function unavailable(failed: boolean): IndexStatistics {
  return {
    scopeComplete: false,
    indexedPapers: 0, totalChunks: 0, avgChunksPerPaper: 0,
    modelId: failed ? 'Error' : 'none',
    storageSize: failed ? 'Error' : '0 KB',
    databasePath: databasePath(),
    lastIndexed: failed ? 'Error' : 'Never',
  };
}

async function metadata(store: StatsStore, key: string, logger: Log): Promise<string | undefined> {
  try {
    const value = await store.getMetadata(key);
    return value == null || value === '' ? undefined : String(value);
  } catch (error) {
    logger.debug(`Could not read ${key}: ${error}`);
    return undefined;
  }
}

// The public API historically returns these English labels, including for legacy modes.
function modeLabel(mode?: string): string | undefined {
  switch (mode) {
    case 'abstract': return 'Abstract Only';
    case 'full':
    case 'fulltext':
    case 'hybrid': return 'Full Paper';
    default: return mode;
  }
}

export async function getIndexStatistics(ready: () => Promise<StatsStore | null>, logger: Log): Promise<IndexStatistics> {
  try {
    const store = await ready();
    if (!store) {
      logger.warn('getStats(): vectorStore is null');
      return unavailable(false);
    }
    const scope = { complete: true };
    const stats = await store.getStats(scope);
    // Older clears and removal of the final item can leave stale run metadata.
    const indexedWithMode = stats.indexedPapers ? modeLabel(await metadata(store, 'indexingMode', logger)) : undefined;
    const ms = stats.indexedPapers ? parseInt(await metadata(store, 'lastIndexDurationMs', logger) || '', 10) : NaN;
    return {
      scopeComplete: scope.complete,
      indexedPapers: stats.indexedPapers,
      totalChunks: stats.totalChunks,
      avgChunksPerPaper: stats.avgChunksPerPaper,
      modelId: stats.modelId === 'none' ? 'None' : stats.modelId.replace('Xenova/', ''),
      storageSize: storageSize(stats.storageUsedBytes),
      databasePath: databasePath(store),
      lastIndexed: stats.lastIndexed?.toLocaleString() || 'Never',
      lastIndexDuration: isNaN(ms) ? undefined : formatDuration(ms),
      indexedWithMode,
    };
  } catch (error) {
    logger.error(`Failed to get stats: ${error}`);
    return unavailable(true);
  }
}
