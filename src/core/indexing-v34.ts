/** One request and one checkpoint policy for all user and automatic commands. */
import { identityFromItem, type StableIdentity } from './identity-resolver';
import { identity, type Attempt, type Passage, type Source } from './index-rows-v34';
import type { IndexStoreV34, Snapshot } from './index-store-v34';
import type { WriteResult } from './index-write-v34';
import { embedChunks, validVector, type BatchPipeline, type EmbedChunksResult } from './indexing-batch';
import { getScopeV34 } from './storage-factory';
import { hasExcludeTag } from './index-settings';
import { readSources, type SourceRead } from './sources-v34';
import type { ExtractionProgress } from './text-extractor';
import { getChunkOptionsFromPrefs } from '../utils/chunker';
import { getString } from '../utils/locale';

declare const Zotero: any;
declare const Services: any;

const CHECKPOINT_SIZE = 10;
type Batch = { number: number; total: number; start: number; items: any[] };
type Kind = 'bulk' | 'backfill' | 'auto' | 'model' | 'repair';
type Committed = {
  recordedItemIds: number[];
  partialItemIds: number[];
  chunkCount: number;
};

export function freezeRequest(modelId: string) {
  return Object.freeze({ ...getScopeV34(modelId), limits: Object.freeze(getChunkOptionsFromPrefs(Zotero)) });
}
export type FrozenRequest = ReturnType<typeof freezeRequest>;

export function describeRequest(request: FrozenRequest) {
  return getString('indexing-repairScope', { model: request.modelId,
    mode: getString(request.mode === 'full' ? 'pref-fullPaper' : 'pref-abstractOnly'),
    notes: request.includeChildNotes ? '✓' : '✗' });
}

export interface IndexingOptions {
  kind: Kind;
  request: FrozenRequest;
  confirmReduction?(types: ReadonlySet<Source>): boolean;
  onStart?(batch: Batch): void;
  onExtract?(batch: Batch, progress: ExtractionProgress): void;
  onEmbedding?(batch: Batch, total: number): void;
  onProgress?(batch: Batch, processed: number, total: number): void;
  onSaving?(batch: Batch, embedded: EmbedChunksResult): void;
  /** Report only after the checkpoint has committed. */
  onVerified?(previous: Snapshot, read: SourceRead, failed: SourceRead['chunks'], result: WriteResult): void;
  onCommit?(batch: Batch, commit: Committed): void;
  checkpoint?(): Promise<void>;
}

export class ReductionDeclined extends Error {}

function confirmReduction(types: ReadonlySet<Source>) {
  const sources = [...types].map(type => getString('indexing-source-' + type)).join(', ');
  return Services.prompt.confirm(Zotero.getMainWindow(), getString('indexing-title'),
    getString('indexing-reduceConfirm', { sources }));
}

/** Ordinary passes compare the whole fingerprint for this exact configuration.
 * Repair also checks for holes in an otherwise searchable set of passages. */
export function decideItem(previous: Snapshot, read: SourceRead, repair: boolean) {
  if (!read.success) return previous.indexedAt ? 'retain' : 'partial';
  if (!repair && previous.chunks.length && previous.contentHash === read.contentHash &&
      !previous.needsUpdate && !previous.needsRetry && !read.removedSources.length) return 'unchanged';
  return 'replace';
}

interface Work {
  id: StableIdentity;
  item: any;
  previous: Snapshot;
  read: SourceRead;
  decision: ReturnType<typeof decideItem>;
}

function chunkId(itemId: number, index: number) {
  return `${itemId}_${index}`;
}

async function embedBatch(
  work: Work[], batch: Batch, options: IndexingOptions, pipeline: BatchPipeline, checkpoint: () => Promise<void>,
) {
  const inputs = [];
  const reused = new Map<string, { embedding: number[]; modelId: string }>();
  for (const { item, previous, read, decision } of work) {
    if (decision === 'retain' || decision === 'unchanged') continue;
    const vectors = new Map(previous.chunks.map(p => [p.chunkText, p.embedding]));
    for (const [index, chunk] of read.chunks.entries()) {
      const id = chunkId(item.id, index);
      const vector = vectors.get(chunk.chunkText);
      if (vector && validVector(vector, options.request.dimensions)) {
        reused.set(id, { embedding: vector.slice(), modelId: options.request.modelId });
      } else inputs.push({ id, text: chunk.chunkText, title: read.title });
    }
  }
  options.onEmbedding?.(batch, inputs.length);
  const embedded = await embedChunks(inputs, async processed => {
    await checkpoint();
    options.onProgress?.(batch, processed, inputs.length);
  }, pipeline, options.request.dimensions);
  for (const [id, vector] of reused) embedded.embeddings.set(id, vector);
  embedded.reused = reused.size;
  return embedded;
}

function assemble(work: Work, result: EmbedChunksResult, request: FrozenRequest): Attempt {
  const { id, item, read, decision, previous } = work;
  const { title, abstract, contentHash, wasTruncated, removedSources } = read;
  // The writer rechecks equivalence under lock when also reducing the scope.
  const chunks: Passage[] = [];
  if (decision === 'unchanged') chunks.push(...previous.chunks);
  else if (decision !== 'retain') {
    for (const [index, chunk] of read.chunks.entries()) {
      const vector = result.embeddings.get(chunkId(item.id, index));
      if (!vector && result.failedItemIds.has(item.id)) continue;
      if (!vector || vector.modelId !== request.modelId || vector.embedding.length !== request.dimensions ||
          !vector.embedding.every(Number.isFinite)) throw new Error('Invalid vector for the requested model');
      chunks.push({ ...chunk, embedding: vector.embedding });
    }
  }
  const success = read.success && !result.failedItemIds.has(item.id);
  const issue = read.issues.find(i => i.reason !== 'unknown');
  const failed = !success && read.chunks.find((_, n) => result.failedChunkIds.has(chunkId(item.id, n)));
  return {
    ...id, title, abstract, success, removedSources,
    problem: issue && issue.reason !== 'unknown' ? { sourceType: issue.sourceType, reason: issue.reason } :
      failed ? { sourceType: failed.sourceType, reason: 'embedding' } : undefined,
    chunks: !success && previous.indexedAt ? [] : chunks,
    ...(success && { indexedAt: new Date().toISOString(), contentHash, wasTruncated }),
  };
}

export async function processV34(
  store: IndexStoreV34, logger: { warn(...args: any[]): void }, items: any[], modelId: string,
  options: IndexingOptions, invalidate: (ids: number[]) => void, pipeline: BatchPipeline,
  checkpoint: () => Promise<void>,
) {
  const { request, kind } = options;
  if (request.modelId !== modelId || request.mode === 'intermediate') throw new Error('Invalid indexing request');
  const automatic = kind === 'auto';
  // Completion can target damaged passages even when the fingerprint still matches.
  const verify = kind === 'repair' || kind === 'model';
  const initial = store.begin({ ...request, kind: automatic ? 'automatic' : verify ? 'repair' : 'ordinary' });
  const targets = items.map(item => ({ item, id: identityFromItem(item) }));
  const excluded = await store.excludedSources(initial, targets.flatMap(t => t.id ? [t.id] : []));
  if (excluded.size && !automatic && !(options.confirmReduction ?? confirmReduction)(excluded)) {
    throw new ReductionDeclined('Cancelled by user');
  }
  const pass = Object.freeze({ ...initial, confirmReduction: !automatic && !!excluded.size });
  const stats = {
    recorded: 0, chunks: 0, failed: 0, skipped: 0, removed: 0, unchanged: 0, deferred: 0,
    retainedPdfs: 0, retainedSnapshots: 0, reused: 0, truncated: [] as string[], failedTitles: [] as string[],
  };
  const total = Math.ceil(targets.length / CHECKPOINT_SIZE);
  for (let start = 0; start < targets.length; start += CHECKPOINT_SIZE) {
    await checkpoint();
    const group = targets.slice(start, start + CHECKPOINT_SIZE);
    const batch = { start, total, number: 1 + start / CHECKPOINT_SIZE, items: group.map(t => t.item) };
    options.onStart?.(batch);
    const rows = await store.read(pass, group.flatMap(t => t.id ? [t.id] : []));
    const snapshots = new Map(rows.map(row => [identity(row), row]));
    const work: Work[] = [];
    for (const [index, { item, id }] of group.entries()) {
      await checkpoint();
      const previous = id && snapshots.get(identity(id));
      if (!id || !previous || item.deleted || hasExcludeTag(item)) { stats.removed++; continue; }
      if (automatic && excluded.size && await store.needsReduction(pass, [id])) {
        stats.deferred++;
        continue;
      }
      const read = await readSources(item, pass, previous, request.limits, verify ? checkpoint : undefined);
      options.onExtract?.(batch, { current: index + 1, total: group.length, currentTitle: read.title,
        status: read.success ? 'done' : 'error', skipped: stats.skipped });
      const decision = decideItem(previous, read, verify);
      if (decision === 'unchanged' && !pass.confirmReduction) { stats.unchanged++; continue; }
      if (!read.success && kind !== 'repair') {
        const failures = read.issues.map(i => [i.sourceType, i.key, i.pages?.join(',')].filter(Boolean).join(' '));
        logger.warn(`Item ${item.id} needs retry after reading ${failures.join(', ')}`);
        if (previous.indexedAt && read.issues.some(i => i.sourceType === 'pdf')) stats.retainedPdfs++;
        else if (previous.indexedAt && read.issues.some(i => i.sourceType === 'html')) stats.retainedSnapshots++;
        else stats.failedTitles.push(read.title);
      }
      work.push({ id, item, previous, read, decision });
    }
    await checkpoint();
    if (!work.length) continue;
    const embedded = await embedBatch(work, batch, options, pipeline, checkpoint);
    const attempts = work.map(row => assemble(row, embedded, request));
    options.onSaving?.(batch, embedded);
    await checkpoint();
    const outcomes = await store.commit(pass, attempts);
    const commit: Committed = { recordedItemIds: [], partialItemIds: [], chunkCount: 0 };
    outcomes.forEach((result, index) => {
      const { outcome, inserted } = result;
      const { item, previous, read } = work[index];
      options.onVerified?.(previous, read,
        read.chunks.filter((_, n) => embedded.failedChunkIds.has(chunkId(item.id, n))), result);
      if (outcome === 'deferred') { stats.deferred++; return; }
      if (outcome === 'unchanged') { stats.unchanged++; return; }
      if (outcome === 'retry') {
        if (inserted) commit.partialItemIds.push(item.id);
      } else {
        commit.recordedItemIds.push(item.id);
        if (read.wasTruncated) stats.truncated.push(read.title);
      }
      commit.chunkCount += inserted;
    });
    stats.recorded += commit.recordedItemIds.length;
    stats.chunks += commit.chunkCount;
    stats.failed += embedded.failedChunks;
    stats.reused += embedded.reused;
    invalidate(work.map(row => row.item.id));
    options.onCommit?.(batch, commit);
  }
  return stats;
}
