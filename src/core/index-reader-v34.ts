/** Read shared passages once, independently of the number of attempted configurations. */
import type { CachedEmbedding } from './embedding-cache';
import type { StableIdentity } from './identity-resolver';
import type { IndexConnection } from './index-schema-v34';
import { includes, modelKey, validEncoding, type Scope, type Source } from './index-rows-v34';
import { resolveItemAccess } from './item-access';
import { escapeLikePattern } from './keyword-backfill';
import type { ReadScope } from './storage-types';
import { VectorDecoder } from './vector-decoder';

// Only constants enter the SQL. Use the same source policy as the writer.
function origins(scope: Scope): string {
  const sources: Source[] = ['summary', 'html', 'pdf', 'note'];
  return sources.filter(s => includes(scope, s)).map(s => `'${s}'`).join(',');
}

export function visible(id: StableIdentity, scope?: ReadScope): boolean {
  const access = resolveItemAccess(id);
  if (scope && access.state === 'wait') scope.complete = false;
  return access.state === 'ready';
}

/** Use the model/item/source index for repair estimates. Existence is enough,
 * even with many PDF passages and multiple configurations for the same item. */
export async function countDocumentParents(db: IndexConnection, scope: Scope) {
  if (scope.mode === 'abstract') return 0;
  const model = await modelKey(db, scope, false);
  if (model === null) return 0;
  const rows = await db.execute(`SELECT i.library_key, i.item_key FROM items i WHERE EXISTS (
    SELECT 1 FROM chunks c WHERE c.model_pk=? AND c.item_pk=i.item_pk
      AND c.source_type IN (${scope.mode === 'full' ? "'pdf','html'" : "'html'"}))`, [model]);
  let count = 0;
  for (const row of rows) {
    if (visible({ libraryKey: String(row.getResultByIndex(0)), itemKey: String(row.getResultByIndex(1)) })) count++;
  }
  return count;
}

/** Repair inspects the active model before applying the confirmed mode. A
 * failed attempt can have no passages, and a damaged index can have passages
 * without any attempt row. Neither the other models nor their access gaps count. */
export async function repairCandidates(db: IndexConnection, scope: Scope, read?: ReadScope,
  selection?: StableIdentity[]) {
  const model = await modelKey(db, scope, false);
  if (model === null) return [];
  const parents: StableIdentity[] = [];
  for (let start = 0; start < (selection?.length ?? 1); start += 400) {
    const batch = selection?.slice(start, start + 400);
    const rows = await db.execute(`SELECT i.library_key, i.item_key FROM items i WHERE
        (EXISTS (SELECT 1 FROM item_models WHERE item_pk=i.item_pk AND model_pk=?)
         OR EXISTS (SELECT 1 FROM chunks WHERE item_pk=i.item_pk AND model_pk=?))
        ${batch ? `AND (i.library_key, i.item_key) IN (VALUES ${batch.map(() => '(?,?)').join(',')})` : ''}
      ORDER BY i.item_pk`,
      [model, model, ...(batch?.flatMap(id => [id.libraryKey, id.itemKey]) ?? [])]);
    for (const row of rows) {
      parents.push({ libraryKey: String(row.getResultByIndex(0)), itemKey: String(row.getResultByIndex(1)) });
    }
  }
  return parents.filter(id => visible(id, read));
}

/** The exact configuration supplies coverage. Shared passages alone supply searchability. */
export async function summaries(db: IndexConnection, scope: Scope, selection?: StableIdentity[],
  view: 'request' | 'storage' | 'column' = 'request') {
  const model = await modelKey(db, scope, false);
  const allModels = view === 'storage';
  // For an unattempted request, compare with one actual success (T35, T100).
  // Combining Full text without notes and Summary with notes would invent T+.
  const details = view === 'column';
  const previous = details ? `LEFT JOIN item_models prior ON prior.rowid = (
    SELECT p.rowid FROM item_models p WHERE im.item_pk IS NULL
      AND p.item_pk=i.item_pk AND p.model_pk=? AND p.indexed_at IS NOT NULL
      AND p.indexing_mode IN ('abstract','full')
    ORDER BY p.indexed_at DESC, p.indexing_mode DESC, p.include_child_notes DESC LIMIT 1)` : '';
  const items = [];
  for (let start = 0; start < (selection?.length ?? 1); start += 400) {
    const batch = selection?.slice(start, start + 400);
    // Only storage totals need page numbers. Request counts can use the
    // covering index on (model_pk, item_pk, source_type) without chunk payloads.
    const rows = await db.execute(`SELECT i.library_key, i.item_key, im.indexed_at, im.was_truncated,
        im.needs_update, im.needs_retry, count(c.item_pk), ${allModels ? 'count(c.page_number)' : '0'} AS located,
        count(CASE WHEN c.model_pk=? THEN 1 END)
        ${details ? `, i.title, i.abstract, prior.indexing_mode, prior.include_child_notes,
          prior.was_truncated AS prior_limit, prior.needs_update AS prior_update,
          prior.needs_retry AS prior_retry` : ''}
      FROM items i
      LEFT JOIN item_models im ON im.item_pk=i.item_pk AND im.model_pk=?
        AND im.indexing_mode=? AND im.include_child_notes=?
      ${previous}
      LEFT JOIN chunks c ON c.item_pk=i.item_pk AND c.source_type IN (${origins(scope)})
        ${allModels ? '' : 'AND c.model_pk=?'}
      ${batch ? `WHERE (i.library_key, i.item_key) IN (VALUES ${batch.map(() => '(?,?)').join(',')})` : ''}
      GROUP BY i.item_pk`,
      [model, model, scope.mode, Number(scope.includeChildNotes),
        ...(details ? [model] : []), ...(allModels ? [] : [model]),
        ...(batch?.flatMap(id => [id.libraryKey, id.itemKey]) ?? [])]);
    for (const row of rows) {
      const col = (i: number) => row.getResultByIndex(i);
      items.push({
        libraryKey: String(col(0)), itemKey: String(col(1)), indexedAt: col(2) as string | null,
        wasTruncated: !!col(3), needsUpdate: !!col(4), needsRetry: !!col(5),
        allChunks: Number(col(6)), withLocation: Number(col(7)), chunks: Number(col(8)),
        column: details ? {
          title: String(col(9)), abstract: col(10) as string | null,
          previous: col(11) == null ? undefined : {
            mode: col(11) as 'abstract' | 'full', includeChildNotes: !!col(12),
            wasTruncated: !!col(13), current: !col(14) && !col(15),
          },
        } : undefined,
      });
    }
  }
  return items;
}

export async function modelStats(db: IndexConnection, scope: Scope) {
  const rows = await db.execute(`SELECT m.model_id, i.library_key, i.item_key, count(*), sum(length(c.embedding))
    FROM chunks c JOIN items i USING(item_pk) JOIN models m USING(model_pk)
    WHERE c.source_type IN (${origins(scope)}) GROUP BY c.model_pk, c.item_pk`);
  const stats = new Map<string, { modelId: string; items: number; chunks: number; storageBytes: number }>();
  for (const row of rows) {
    const col = (i: number) => row.getResultByIndex(i);
    if (!visible({ libraryKey: String(col(1)), itemKey: String(col(2)) })) continue;
    const modelId = String(col(0));
    const entry = stats.get(modelId) ?? { modelId, items: 0, chunks: 0, storageBytes: 0 };
    entry.items++;
    entry.chunks += Number(col(3));
    entry.storageBytes += Number(col(4));
    stats.set(modelId, entry);
  }
  return [...stats.values()];
}

/** Bound driver memory during cold loads. Resolve membership on every use of the cache. */
export async function candidates(db: IndexConnection, scope: Scope, libraryKey: string | undefined,
  invalid: (id: StableIdentity, index: number, source: Source, key?: string) => void) {
  const model = await modelKey(db, scope, false);
  const result: CachedEmbedding[] = [];
  if (model === null) return result;
  const decoder = new VectorDecoder();
  let after = [0, -1];
  for (;;) {
    const rows = await db.execute(`SELECT c.item_pk, c.chunk_index, i.library_key, i.item_key, i.title,
        c.text_source, c.page_number, c.paragraph_index, c.note_key, c.attachment_key, c.embedding, c.source_type
      FROM chunks c JOIN items i USING(item_pk)
      WHERE c.model_pk=? AND c.source_type IN (${origins(scope)})
        AND (c.item_pk, c.chunk_index) > (?,?) ${libraryKey ? 'AND i.library_key=?' : ''}
      ORDER BY c.item_pk, c.chunk_index LIMIT 512`, [model, ...after, ...(libraryKey ? [libraryKey] : [])]);
    for (const row of rows) {
      const col = (i: number) => row.getResultByIndex(i);
      const optional = <T>(i: number) => (col(i) ?? undefined) as T | undefined;
      const encoded = String(col(10));
      const embedding = validEncoding(encoded, scope.dimensions) ? decoder.decode(encoded) : null;
      if (!embedding || embedding.length !== scope.dimensions || !embedding.every(Number.isFinite)) {
        invalid({ libraryKey: String(col(2)), itemKey: String(col(3)) }, Number(col(1)),
          col(11) as Source, optional<string>(9) ?? optional<string>(8));
        continue;
      }
      result.push({
        itemPk: Number(col(0)), chunkIndex: Number(col(1)), libraryKey: String(col(2)), itemKey: String(col(3)),
        title: String(col(4)), textSource: col(5) as CachedEmbedding['textSource'], modelId: scope.modelId,
        pageNumber: optional<number>(6), paragraphIndex: optional<number>(7), noteKey: optional<string>(8),
        attachmentKey: optional<string>(9), embedding,
      });
    }
    if (rows.length < 512) return result;
    // Advance even if every vector on this SQL page was unreadable.
    const last = rows[rows.length - 1];
    after = [Number(last.getResultByIndex(0)), Number(last.getResultByIndex(1))];
  }
}

type Snippets = { pairs: { itemPk: number; chunkIndex: number }[] } | { itemPks: number[]; terms: string[] };

/** A passage number is unique only for its item and model. Keep text out of the vector cache. */
export async function snippets(db: IndexConnection, scope: Scope, query: Snippets) {
  const result = new Map<string, string>();
  const model = await modelKey(db, scope, false);
  if (model === null) return result;
  const rows = [];
  const select = `SELECT c.item_pk, c.chunk_index, c.chunk_text, i.library_key, i.item_key
    FROM chunks c JOIN items i USING(item_pk)
    WHERE c.model_pk=? AND c.source_type IN (${origins(scope)})`;
  if ('pairs' in query) {
    for (let start = 0; start < query.pairs.length; start += 400) {
      const batch = query.pairs.slice(start, start + 400);
      rows.push(...await db.execute(`${select} AND (c.item_pk, c.chunk_index)
        IN (VALUES ${batch.map(() => '(?,?)').join(',')})`,
        [model, ...batch.flatMap(p => [p.itemPk, p.chunkIndex])]));
    }
  } else if (query.itemPks.length && query.terms.length) {
    const terms = query.terms.map(escapeLikePattern);
    const keys = [...new Set(query.itemPks)];
    rows.push(...await db.execute(`${select} AND c.item_pk IN (${keys.map(() => '?').join(',')})
      AND (${terms.map(() => `c.chunk_text LIKE ? ESCAPE '\\'`).join(' OR ')})
      ORDER BY c.item_pk, c.chunk_index LIMIT 600`, [model, ...keys, ...terms]));
  }
  for (const row of rows) {
    const col = (i: number) => row.getResultByIndex(i);
    const text = col(2);
    if (typeof text === 'string' && text && visible({ libraryKey: String(col(3)), itemKey: String(col(4)) })) {
      result.set(`${col(0)}:${col(1)}`, text);
    }
  }
  return result;
}
