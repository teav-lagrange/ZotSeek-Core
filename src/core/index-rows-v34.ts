/** SQLite v34 data shared by the reader and the transactional writer. */
import type { StableIdentity } from './identity-resolver';
import type { IndexConnection } from './index-schema-v34';
import type { TextSourceType } from './text-source-type';

export type Source = 'summary' | 'html' | 'pdf' | 'note';
/** One confirmed cause for the current session. Never written to SQLite. */
export interface IndexProblem {
  sourceType: Source | 'attachment';
  reason: 'missing' | 'unreadable' | 'unverified' | 'embedding';
}
export interface Scope {
  modelId: string;
  dimensions: number;
  mode: 'abstract' | 'intermediate' | 'full';
  includeChildNotes: boolean;
}

export interface Passage {
  sourceType: Source;
  textSource: Exclude<TextSourceType, 'annotation'>;
  chunkText: string | null;
  embedding: readonly number[];
  attachmentKey?: string;
  noteKey?: string;
  pageNumber?: number;
  paragraphIndex?: number;
  startChar?: number;
  endChar?: number;
  bbox?: string;
}

export interface Attempt extends StableIdentity {
  title: string;
  abstract: string | null;
  chunks: readonly Passage[];
  /** A success with no chunks requires a verified empty read of the whole request. */
  success: boolean;
  problem?: IndexProblem;
  indexedAt?: string;
  contentHash?: string;
  wasTruncated?: boolean;
  /** A confirmed removal still takes effect on an otherwise uncertain read (T77). */
  removedSources?: readonly { sourceType: Exclude<Source, 'summary'>; key: string }[];
}

export type StoredPassage = Omit<Passage, 'embedding'> & { chunkIndex: number; embedding: string };
export interface Header extends StableIdentity {
  hasHistory: boolean;
  itemPk: number;
  title: string;
  abstract: string | null;
  indexedAt: string | null;
  contentHash: string | null;
  wasTruncated: boolean;
  needsUpdate: boolean;
  needsRetry: boolean;
  sources: Source[];
}

export function identity(id: StableIdentity): string {
  if (!id.libraryKey.trim() || !id.itemKey.trim()) throw new Error('Missing stable item identity');
  return JSON.stringify([id.libraryKey, id.itemKey]);
}

export function includes(scope: Scope, source: Source): boolean {
  switch (source) {
    case 'summary': return true;
    case 'html': return scope.mode !== 'abstract';
    case 'pdf': return scope.mode === 'full';
    case 'note': return scope.includeChildNotes;
    default: throw new Error('Unknown passage source');
  }
}

export function validateScope(scope: Scope): void {
  if (!scope.modelId.trim() || !Number.isSafeInteger(scope.dimensions) || scope.dimensions < 1 ||
      !['abstract', 'intermediate', 'full'].includes(scope.mode) || typeof scope.includeChildNotes !== 'boolean') {
    throw new Error('Invalid v34 request');
  }
}

export async function modelKey(db: IndexConnection, scope: Scope, create: boolean): Promise<number | null> {
  const [row] = await db.execute('SELECT model_pk, dimensions FROM models WHERE model_id = ?', [scope.modelId]);
  if (row) {
    if (row.getResultByIndex(1) !== scope.dimensions) throw new Error('Model dimensions changed');
    return Number(row.getResultByIndex(0));
  }
  if (!create) return null;
  const [created] = await db.execute('INSERT INTO models(model_id, dimensions) VALUES (?, ?) RETURNING model_pk',
    [scope.modelId, scope.dimensions]);
  return Number(created.getResultByIndex(0));
}

// One exact configuration per parent. Inspect passage origins without fetching
// vector payloads for unchanged items or multiplying them by configuration count.
export async function headers(db: IndexConnection, scope: Scope, model: number | null, ids: StableIdentity[]) {
  const result = new Map<string, Header>();
  for (let start = 0; start < ids.length; start += 400) {
    const batch = ids.slice(start, start + 400);
    const rows = await db.execute(`SELECT i.library_key, i.item_key, i.item_pk, i.title, i.abstract,
        im.indexed_at, im.content_hash, im.was_truncated, im.needs_update, im.needs_retry,
        (SELECT group_concat(DISTINCT source_type) FROM chunks WHERE item_pk=i.item_pk AND model_pk=?),
        im.item_pk IS NOT NULL AS has_history
      FROM items i LEFT JOIN item_models im ON im.item_pk=i.item_pk AND im.model_pk=?
        AND im.indexing_mode=? AND im.include_child_notes=?
      WHERE (i.library_key, i.item_key) IN (VALUES ${batch.map(() => '(?,?)').join(',')})`,
      [model, model, scope.mode, Number(scope.includeChildNotes), ...batch.flatMap(i => [i.libraryKey, i.itemKey])]);
    for (const row of rows) {
      const col = (i: number) => row.getResultByIndex(i);
      const id = { libraryKey: String(col(0)), itemKey: String(col(1)) };
      result.set(identity(id), {
        ...id, itemPk: Number(col(2)), title: String(col(3)), abstract: col(4) as string | null,
        indexedAt: col(5) as string | null, contentHash: col(6) as string | null,
        wasTruncated: !!col(7), needsUpdate: !!col(8), needsRetry: !!col(9),
        sources: col(10) ? String(col(10)).split(',') as Source[] : [], hasHistory: !!col(11),
      });
    }
  }
  return result;
}

export async function passages(db: IndexConnection, model: number, keys: number[]) {
  const result = new Map<number, StoredPassage[]>();
  for (let start = 0; start < keys.length; start += 400) {
    const batch = keys.slice(start, start + 400);
    const rows = await db.execute(`SELECT item_pk, chunk_index, source_type, chunk_text, text_source, embedding,
        page_number, paragraph_index, start_char, end_char, bbox, note_key, attachment_key
      FROM chunks WHERE model_pk=? AND item_pk IN (${batch.map(() => '?').join(',')})
      ORDER BY item_pk, chunk_index`, [model, ...batch]);
    for (const row of rows) {
      const col = (i: number) => row.getResultByIndex(i);
      const optional = <T>(i: number) => (col(i) ?? undefined) as T | undefined;
      const key = Number(col(0));
      const group = result.get(key) ?? [];
      group.push({
        chunkIndex: Number(col(1)), sourceType: col(2) as Source, chunkText: col(3) as string | null,
        textSource: col(4) as Passage['textSource'], embedding: String(col(5)),
        pageNumber: optional<number>(6), paragraphIndex: optional<number>(7),
        startChar: optional<number>(8), endChar: optional<number>(9),
        bbox: optional<string>(10), noteKey: optional<string>(11), attachmentKey: optional<string>(12),
      });
      result.set(key, group);
    }
  }
  return result;
}

export function encode(p: Passage, chunkIndex: number, scope: Scope): StoredPassage {
  if (!includes(scope, p.sourceType)) throw new Error('Passage outside the indexing request');
  if (p.embedding.length !== scope.dimensions) throw new Error('Wrong embedding dimensions');
  const vector = new Float32Array(p.embedding);
  if (!vector.every(Number.isFinite)) throw new Error('Invalid embedding');
  let bytes = '';
  for (const byte of new Uint8Array(vector.buffer)) bytes += String.fromCharCode(byte);
  return { ...p, chunkIndex, embedding: btoa(bytes) };
}

/** v34 stores Base64 Float32 bytes. Reject other encodings before invoking
 * the shared search decoder, which can also read historical JSON vectors. */
export function validEncoding(encoded: string, dimensions: number) {
  const size = dimensions * 4;
  if (encoded.length !== 4 * Math.ceil(size / 3) || encoded.startsWith('[')) return false;
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  return padding === (3 - size % 3) % 3;
}

/** One bad vector must not prevent a full repair or hide healthy passages. */
export function decode(p: StoredPassage, dimensions: number): (Passage & { chunkIndex: number }) | null {
  if (!validEncoding(p.embedding, dimensions)) return null;
  let binary: string;
  try { binary = atob(p.embedding); }
  catch { return null; }
  if (binary.length !== dimensions * 4) return null;
  const vector = new Float32Array(Uint8Array.from(binary, ch => ch.charCodeAt(0)).buffer);
  if (!vector.every(Number.isFinite)) return null;
  return { ...p, embedding: Array.from(vector) };
}
