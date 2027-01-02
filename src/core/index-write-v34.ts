import type { IndexConnection } from './index-schema-v34';
import { encode, headers, identity, includes, modelKey, passages,
  type Attempt, type Header, type Scope, type Source, type StoredPassage } from './index-rows-v34';
import type { StableIdentity } from './identity-resolver';

export interface Request extends Scope {
  kind?: 'ordinary' | 'automatic' | 'repair';
  confirmReduction?: boolean;
  signal?: AbortSignal;
}

export type Outcome = 'success' | 'retry' | 'unchanged' | 'deferred';
export interface WriteResult { outcome: Outcome; inserted: number; pending?: boolean }

export function checkCancelled(request: Request) {
  if (request.signal?.aborted) throw new Error('Indexing cancelled');
}

const affected = {
  summary: '1',
  html: "indexing_mode IN ('intermediate','full')",
  pdf: "indexing_mode='full'",
  note: 'include_child_notes=1',
};

/** Only previously attempted requests can be invalidated. Never clear an incident here. */
export async function invalidate(db: IndexConnection, item: number, sources: Source[], model?: number,
  current?: { model: number; scope: Scope }) {
  if (!sources.length) return;
  const params: (number | string)[] = [item];
  if (model !== undefined) params.push(model);
  if (current) params.push(current.model, current.scope.mode, Number(current.scope.includeChildNotes));
  await db.execute(`UPDATE item_models SET needs_update=1 WHERE item_pk=? AND needs_update=0
    ${model === undefined ? '' : 'AND model_pk=?'}
    ${current ? 'AND NOT (model_pk=? AND indexing_mode=? AND include_child_notes=?)' : ''}
    AND (${sources.map(s => affected[s]).join(' OR ')})`, params);
}

function excluded(request: Scope, row?: Header) {
  return row?.sources.filter(source => !includes(request, source)) ?? [];
}

function canReduce(request: Request) {
  return request.confirmReduction && request.kind !== 'automatic';
}

async function removeExcluded(db: IndexConnection, pk: number, model: number, sources: Source[]) {
  await db.execute(`DELETE FROM chunks WHERE item_pk=? AND model_pk=? AND source_type IN (${sources.map(() => '?')})`,
    [pk, model, ...sources]);
  await invalidate(db, pk, sources, model);
}

export async function reduce(db: IndexConnection, request: Request, id: StableIdentity) {
  const model = await modelKey(db, request, false);
  if (model === null) return 'unchanged';
  const row = (await headers(db, request, model, [id])).get(identity(id));
  const removed = excluded(request, row);
  if (!row || !removed.length) return 'unchanged';
  if (!canReduce(request)) return 'deferred';
  await removeExcluded(db, row.itemPk, model, removed);
  return 'reduced';
}

function values(p: StoredPassage) {
  return [p.sourceType, p.chunkText, p.textSource, p.embedding, p.pageNumber ?? null,
    p.paragraphIndex ?? null, p.startChar ?? null, p.endChar ?? null, p.bbox ?? null,
    p.noteKey ?? null, p.attachmentKey ?? null];
}

async function insert(db: IndexConnection, item: number, model: number, chunks: StoredPassage[], request: Request) {
  // 64 x 14 bindings fits even SQLite's older 999-variable limit.
  for (let i = 0; i < chunks.length; i += 64) {
    checkCancelled(request);
    const batch = chunks.slice(i, i + 64);
    await db.execute(`INSERT INTO chunks (item_pk, chunk_index, model_pk, source_type, chunk_text, text_source,
      embedding, page_number, paragraph_index, start_char, end_char, bbox, note_key, attachment_key)
      VALUES ${batch.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}`,
      batch.flatMap(p => [item, p.chunkIndex, model, ...values(p)]));
  }
}

async function itemKey(db: IndexConnection, request: Request, model: number, attempt: Attempt, old?: Header) {
  if (old && old.title === attempt.title && old.abstract === attempt.abstract) {
    return { pk: old.itemPk, sameCard: true };
  }
  if (old && !attempt.success) {
    // A first usable summary can replace an empty failed attempt (T14).
    // Never mix a new title with an earlier verified snapshot (T101).
    const [protectedItem] = await db.execute(`SELECT 1 FROM item_models WHERE item_pk=? AND indexed_at IS NOT NULL
      UNION ALL SELECT 1 FROM chunks WHERE item_pk=? AND source_type='summary' LIMIT 1`, [old.itemPk, old.itemPk]);
    if (protectedItem) return { pk: old.itemPk, sameCard: false };
  }
  const [row] = await db.execute(`INSERT INTO items(library_key,item_key,title,abstract) VALUES (?,?,?,?)
    ON CONFLICT(library_key,item_key) DO UPDATE SET title=excluded.title, abstract=excluded.abstract
    RETURNING item_pk`, [attempt.libraryKey, attempt.itemKey, attempt.title, attempt.abstract]);
  const pk = Number(row.getResultByIndex(0));
  if (old) await invalidate(db, pk, ['summary'], undefined, { model, scope: request });
  return { pk, sameCard: true };
}

function removed(attempt: Attempt, p: StoredPassage) {
  return attempt.removedSources?.some(s => s.sourceType === p.sourceType && s.key === (p.attachmentKey ?? p.noteKey));
}

/** First coverage can accumulate reliable progress. Count occurrences so that two
 * identical passages in one source survive a retry without growing on each pass. */
function progress(old: StoredPassage[], incoming: StoredPassage[], sameTitle: boolean) {
  const seen = new Map<string, number>();
  // A fresh inference can change the vector without adding a passage.
  const signature = (p: StoredPassage) => JSON.stringify(values({ ...p, embedding: '' }));
  for (const p of old) {
    const key = signature(p);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  let index = old.length ? old[old.length - 1].chunkIndex + 1 : 0;
  const added: StoredPassage[] = [];
  for (const p of incoming) {
    if (p.sourceType === 'summary' && !sameTitle) continue;
    const key = signature(p);
    const count = seen.get(key) ?? 0;
    if (count) seen.set(key, count - 1);
    else added.push({ ...p, chunkIndex: index++ });
  }
  return added;
}

async function writePassages(db: IndexConnection, request: Request, attempt: Attempt, item: number,
  model: number, old: Header | undefined, previous: StoredPassage[], sameCard: boolean) {
  const changed = new Set<Source>();
  let inserted = 0;
  if (attempt.success) {
    const next = attempt.chunks.map((p, i) => encode(p, i, request));
    if (next.some(p => removed(attempt, p))) throw new Error('Removed source in new passages');
    // Shared passages can satisfy several configurations. Ignore physical index
    // gaps when comparing content and links for each source type.
    for (const source of new Set([...previous, ...next].map(p => p.sourceType))) {
      const group = (rows: StoredPassage[]) => rows.filter(p => p.sourceType === source);
      const before = group(previous);
      const after = group(next);
      if (before.length !== after.length || before.some((p, i) => {
        const other = values(after[i]);
        return values(p).some((value, j) => value !== other[j]);
      })) changed.add(source);
    }
    if (!changed.size) return 0;
    if (previous.length) await db.execute('DELETE FROM chunks WHERE item_pk=? AND model_pk=?', [item, model]);
    await insert(db, item, model, next, request);
    inserted = next.length;
  } else {
    // Deletion requires positive evidence, even when the replacement failed.
    for (const { sourceType, key } of attempt.removedSources ?? []) {
      if (!previous.some(p => p.sourceType === sourceType && (p.attachmentKey ?? p.noteKey) === key)) continue;
      const column = sourceType === 'note' ? 'note_key' : 'attachment_key';
      await db.execute(`DELETE FROM chunks WHERE item_pk=? AND model_pk=? AND source_type=? AND ${column}=?`,
        [item, model, sourceType, key]);
      changed.add(sourceType);
    }
    if (!old?.indexedAt) {
      const incoming = attempt.chunks.map((p, i) => encode(p, i, request)).filter(p => !removed(attempt, p));
      const added = progress(previous, incoming, sameCard);
      await insert(db, item, model, added, request);
      inserted = added.length;
      for (const p of added) changed.add(p.sourceType);
    }
  }
  await invalidate(db, item, [...changed], model, { model, scope: request });
  return inserted;
}

async function record(db: IndexConnection, request: Request, item: number, model: number,
  attempt: Attempt, pending: boolean) {
  const key = [item, model, request.mode, Number(request.includeChildNotes)];
  if (attempt.success) {
    await db.execute(`INSERT INTO item_models(item_pk,model_pk,indexing_mode,include_child_notes,
        indexed_at,content_hash,was_truncated,needs_update,needs_retry) VALUES(?,?,?,?,?,?,?,?,0)
      ON CONFLICT(item_pk,model_pk,indexing_mode,include_child_notes) DO UPDATE SET
        indexed_at=excluded.indexed_at, content_hash=excluded.content_hash, was_truncated=excluded.was_truncated,
        needs_update=excluded.needs_update, needs_retry=0`,
      [...key, attempt.indexedAt!, attempt.contentHash!, Number(!!attempt.wasTruncated), Number(pending)]);
  } else {
    await db.execute(`INSERT INTO item_models(item_pk,model_pk,indexing_mode,include_child_notes,
        needs_update,needs_retry) VALUES(?,?,?,?,?,1)
      ON CONFLICT(item_pk,model_pk,indexing_mode,include_child_notes) DO UPDATE SET
        needs_retry=1, needs_update=max(needs_update,excluded.needs_update)
      WHERE needs_retry=0 OR needs_update<excluded.needs_update`, [...key, Number(pending)]);
  }
}

/** Run under BEGIN IMMEDIATE. Resolve every numeric identity inside this transaction. */
export async function writeBatch(db: IndexConnection, request: Request, batch: Attempt[],
  changedDuringPass: (id: StableIdentity) => boolean, verifiedEmpty: (id: StableIdentity) => boolean,
): Promise<WriteResult[]> {
  const model = (await modelKey(db, request, true))!;
  const rows = await headers(db, request, model, batch);
  const work = batch.map(attempt => {
    const old = rows.get(identity(attempt));
    const drop = excluded(request, old);
    const skip = request.kind !== 'repair' && attempt.success && old?.contentHash === attempt.contentHash &&
      !old?.needsUpdate && !old?.needsRetry && !attempt.removedSources?.length &&
      old?.sources.some(s => includes(request, s));
    const deferred = drop.length > 0 && !canReduce(request);
    const statusOnly = !attempt.success && old?.indexedAt && !attempt.removedSources?.length;
    return { attempt, old, drop, skip, deferred, statusOnly };
  });
  const stored = await passages(db, model, work.flatMap(({ old, skip, deferred, statusOnly }) =>
    !skip && !deferred && !statusOnly && old?.sources.length ? [old.itemPk] : []));
  const results: WriteResult[] = [];
  for (const { attempt, old, drop, skip, deferred } of work) {
    checkCancelled(request);
    if (deferred) {
      results.push({ outcome: 'deferred', inserted: 0 });
      continue;
    }
    if (old && drop.length) await removeExcluded(db, old.itemPk, model, drop);
    if (skip) {
      results.push({ outcome: 'unchanged', inserted: 0 });
      continue;
    }
    const { pk, sameCard } = await itemKey(db, request, model, attempt, old);
    const previous = (stored.get(pk) ?? []).filter(p => !drop.includes(p.sourceType));
    const inserted = await writePassages(db, request, attempt, pk, model, old, previous, sameCard);
    const pending = changedDuringPass(attempt);
    // Repair compares stored text, links and vectors under lock before skipping
    // a marker update. Re-establish empty-read evidence after a restart.
    if (request.kind === 'repair' && attempt.success && old?.indexedAt && !pending &&
        !drop.length && !inserted && previous.length === attempt.chunks.length &&
        (previous.length || verifiedEmpty(attempt)) && !old.needsRetry && !old.needsUpdate &&
        old.title === attempt.title && old.abstract === attempt.abstract &&
        old.contentHash === attempt.contentHash && old.wasTruncated === !!attempt.wasTruncated) {
      results.push({ outcome: 'unchanged', inserted: 0 });
      continue;
    }
    await record(db, request, pk, model, attempt, pending);
    results.push({ outcome: attempt.success ? 'success' : 'retry', inserted });
  }
  return results;
}
