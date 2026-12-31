/**
 * Vector Store - SQLite-based storage for paper embeddings
 *
 * Uses a separate SQLite database file (zotseek-core.sqlite) that is attached
 * to Zotero's database connection. This approach (inspired by Better BibTeX):
 * - Keeps Zotero's main database clean and unbloated
 * - Allows easy cleanup on uninstall (just delete the file)
 * - Uses Zotero.DB API through ATTACH DATABASE
 * - Provides complete data isolation
 *
 * Much faster than JSON file for:
 * - Large libraries (1000+ papers)
 * - Partial lookups (single item)
 * - Incremental updates
 */

import { DB_FILE, importIfNeeded, isCoreIndexPath, inspectIndex, stampCore } from './index-schema';
import { Logger } from '../utils/logger';
import { getActiveModelId } from './model-registry';
import {
  identityFromItem,
  localItemIDFromIdentity,
  localLibraryIDFromKey,
  bulkResolve,
  libraryKeyFromLocalID,
} from './identity-resolver';
import { VectorDecoder } from './vector-decoder';
import { EmbeddingCache, CachedEmbedding, CacheScope } from './embedding-cache';
import { changeAttachment, checkGeneration, indexGeneration, useAttachment, withIndexWrite } from './index-revision';
import { escapeLikePattern } from './keyword-backfill';
import { DOCUMENT_TEXT_SOURCES, type StoredItemProfile } from './index-integrity';
import type { TextSourceType } from './text-source-type';
import type { IndexedInput, BatchOptions, StoredDocument, PaperEmbedding, ItemIndexStatus, VectorStoreStats } from './storage-types';

// Preserve imports used by older consumers and the in-Zotero test suites.
export type { TextSourceType } from './text-source-type';
export type { PaperEmbedding, ItemIndexStatus, VectorStoreStats } from './storage-types';

declare const Zotero: any;
declare const PathUtils: any;
declare const IOUtils: any;

// Database configuration
const DB_NAME = 'zotseek';           // Schema name when attached
export { SCHEMA_VERSION } from './index-schema';

/**
 * Safety valve on the term-match read behind `getChunkTextsContaining()`.
 *
 * The read is already scoped to one page of results, so this only bites on a
 * very common term across many fully-indexed items. Hitting it costs nothing
 * but precision: the chunks beyond the cap are ranked by similarity alone.
 */
const MAX_TERM_MATCH_CHUNKS = 600;

// Both the read and replacement paths must agree on which rows survive.
const DOCUMENT_SOURCES = [...DOCUMENT_TEXT_SOURCES];
const DOCUMENT_PARAMS = DOCUMENT_SOURCES.map(() => '?').join(', ');

// Only repair includes partial first passes. Probe chunks by item and model
// only when the coverage row is absent. Never load text or embeddings here.
const REPAIR_ITEMS = `FROM ${DB_NAME}.items i WHERE i.library_key != 'orphan' AND (
  EXISTS (SELECT 1 FROM ${DB_NAME}.item_models im WHERE im.item_pk = i.item_pk AND im.model_id = ?)
  OR EXISTS (SELECT 1 FROM ${DB_NAME}.chunks c WHERE c.item_pk = i.item_pk AND c.model_id = ?)
)`;

// Both write paths use the same column order and SQLite parameter budget.
const CHUNK_COLUMNS = [
  'item_pk', 'chunk_index', 'model_id', 'chunk_text', 'text_source', 'embedding',
  'page_number', 'paragraph_index', 'start_char', 'end_char', 'bbox', 'note_key', 'attachment_key',
];
const CHUNK_VALUES = `(${CHUNK_COLUMNS.map(() => '?').join(', ')})`;
const CHUNK_BATCH_SIZE = Math.floor(480 / CHUNK_COLUMNS.length);

function chunkParameters(itemPk: number, e: PaperEmbedding, vector: string) {
  return [
    itemPk, e.chunkIndex ?? 0, e.modelId, e.chunkText || null, e.textSource, vector,
    e.pageNumber ?? null, e.paragraphIndex ?? null, e.startChar ?? null, e.endChar ?? null,
    e.bbox ?? null, e.noteKey ?? null, e.attachmentKey ?? null,
  ];
}

// Bound transient memory by passages, including very large single papers.
// Periodic collection releases the mozStorage rows retained by Gecko.
const CACHE_PAGE_ROWS = 1024;
const CACHE_PAGES_PER_GC = 2;

declare const Components: any;

/**
 * SQLite-based Vector Store
 *
 * Uses a separate database file attached to Zotero's connection.
 * Benefits: O(1) lookups, lower memory, atomic updates, clean uninstall
 */
export class VectorStoreSQLite {
  private logger: Logger;
  private initialized = false;
  /** The init attempt in flight, shared by concurrent callers. */
  private initPromise: Promise<void> | null = null;
  private shutdownPromise?: Promise<void>;
  private readonly pending = new Set<Promise<unknown>>();
  private attached = false;
  private onConnectRegistered = false;
  private readonly generation = indexGeneration();
  private cache = new EmbeddingCache(
    scope => this.loadForCache(scope),
    (rows) => {
      const ids = bulkResolve(rows);
      for (const row of rows) row.itemId = ids.get(`${row.libraryKey}|${row.itemKey}`) ?? -1;
    },
    this.generation,
  );

  constructor() {
    this.logger = new Logger('VectorStoreSQLite');
  }

  private requireRunning(): void {
    if (this.shutdownPromise) throw new Error('ZotSeek store has shut down');
  }

  /** Register before entering Zotero, whose callbacks may initiate shutdown.
   * An admitted write must finish its commit or rollback before DETACH. */
  private keepAttached<T>(work: () => Promise<T>): Promise<T> {
    this.requireRunning();
    const operation = Promise.resolve().then(() => {
      this.requireRunning();
      return work();
    });
    this.pending.add(operation);
    return operation.finally(() => this.pending.delete(operation));
  }

  /**
   * Get the path to the ZotSeek database file
   */
  protected getDbPath(): string {
    return PathUtils.join(Zotero.DataDirectory.dir, DB_FILE);
  }

  /**
   * Initialize the SQLite database
   * - Attaches separate database file to Zotero's connection
   * - Imports a compatible v10 snapshot once
   * - Creates tables in the attached database
   */
  async init(): Promise<void> {
    this.requireRunning();
    if (this.initialized) return;
    // Concurrent callers share one attempt. Startup work and the item column's
    // lazy init can both get here first; two attempts each ran ATTACH, and the
    // second failed with "database zotseek is already in use". A failed
    // attempt is not cached, so a later call retries.
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.keepAttached(() => this.runInit());
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async runInit(): Promise<void> {
    this.logger.info('Initializing SQLite vector store with separate database...');

    try {
      // Check if Zotero.DB exists
      if (!Zotero.DB) {
        throw new Error('Zotero.DB is not available');
      }

      await changeAttachment(this.generation, () => this.openIndex());
      this.requireRunning();

      this.initialized = true;
      this.logger.info('SQLite store initialized successfully');

      // Listen for connection recycling instead of
      // discovering it through a failed query (see registerReattachHook).
      this.registerReattachHook();

      // Get count
      const count = await this.getCount();
      const itemCount = await this.getItemCount();
      this.requireRunning();
      this.logger.info(`SQLite store has ${count} embedding chunks for ${itemCount} items`);
    } catch (error: any) {
      const errorMsg = error?.message || String(error);
      this.logger.error(`Failed to initialize SQLite store: ${errorMsg}`);
      throw new Error(`SQLite init failed: ${errorMsg}`);
    }
  }

  /**
   * Attach the ZotSeek database to Zotero's connection
   */
  protected async attachDatabase(): Promise<void> {
    this.requireRunning();
    const dbPath = this.getDbPath();
    this.logger.info(`Attaching database: ${dbPath}`);

    try {
      const alreadyAttached = await this.isAttachmentLive();
      this.requireRunning();
      if (alreadyAttached) {
        this.logger.info('Database already attached');
        this.attached = true;
        return;
      }

      if (!this.initialized) await importIfNeeded(dbPath, () => this.requireRunning());
      else if (!await IOUtils.exists(dbPath)) throw new Error('Core index missing after disconnect');

      // ATTACH would recreate a file removed by uninstall.
      this.requireRunning();
      await Zotero.DB.queryAsync(`ATTACH DATABASE ? AS ${DB_NAME}`, [dbPath]);
      this.attached = true;
      this.logger.info('Database attached successfully');
    } catch (error: any) {
      this.logger.error(`Failed to attach database: ${error?.message || error}`);
      throw error;
    }
  }

  /**
   * Detach the ZotSeek database from Zotero's connection
   */
  async detachDatabase(): Promise<void> {
    if (!this.attached && !this.generation.rejected) return;

    if (await this.verifyAttachment()) {
      try {
        await Zotero.DB.queryAsync(`DETACH DATABASE ${DB_NAME}`);
      } catch (error) {
        throw Object.assign(new Error('SQLite failed to detach the ZotSeek index'), { cause: error });
      }
      if (await this.verifyAttachment()) throw new Error('ZotSeek index remains attached after detach');
      this.logger.info('Database detached successfully');
    }
    this.attached = false;
    this.generation.rejected = undefined;
  }

  private async verifyAttachment(): Promise<boolean> {
    try {
      return await this.isAttachmentLive(true);
    } catch (error) {
      throw Object.assign(new Error('Could not verify the ZotSeek index attachment'), { cause: error });
    }
  }

  /** A rejected schema can remain quarantined if SQLite is busy. */
  private async releaseRejectedAttachment(): Promise<void> {
    try {
      await this.detachDatabase();
    } catch (error) {
      this.logger.warn(`Failed to detach rejected database: ${error}`);
    }
  }

  /** Never wait for the caller's own transaction on its query path. A retry
   * or a replacement may already have released this particular rejection. */
  private async detachAfterTransaction(): Promise<void> {
    const index = this.generation;
    const rejected = index.rejected;
    try {
      await Zotero.DB.waitForTransaction();
      await changeAttachment(index, async () => {
        if (index.rejected === rejected) await this.releaseRejectedAttachment();
      });
    } catch (error) {
      this.logger.warn(`Cannot release rejected index after transaction: ${error}`);
    }
  }

  /**
   * Ask Zotero to tell us whenever it opens a new database connection, so the
   * ATTACH is restored immediately rather than on the next failed query.
   *
   * Zotero recycles its connection from several paths -- `Zotero.DB.vacuum()`
   * when it proceeds, an offline backup, a corruption or lock recovery -- and
   * each one silently drops every ATTACHed database (issue #35).
   *
   * Zotero runs idle maintenance including backup and
   * vacuum. Note that neither recycles the connection on most passes. The
   * backup is taken with `online: true`, which copies through the live
   * connection without closing it, and `vacuum()` returns early unless it has
   * been ~14 days since the last one (`vacuum.interval`) AND the main database
   * has at least 10% free pages (`vacuum.freelistThreshold`). So this is a
   * roughly fortnightly event, not a five-minute one.
   *
   * The hook still earns its place: the lazy liveness check in access()
   * only protects code paths that go through access(), and only after
   * something has already failed. This restores the ATTACH before anything
   * observes it missing, whenever a recycle happens.
   *
   * Zotero awaits each onConnect callback during connection opening. Keep any
   * error local to Core so the host can use the main database. Re-entry is safe:
   * _getConnectionAsync() assigns this._connection well before it runs the
   * callbacks, so the queries below hit its early return rather than recursing.
   */
  private registerReattachHook(): void {
    if (this.onConnectRegistered) return;
    Zotero.DB.onConnect(() => this.recoverAttachment());

    this.onConnectRegistered = true;
    this.logger.info('Registered Zotero.DB.onConnect hook for automatic re-attach');
  }

  /**
   * Restore the ATTACH after Zotero recycled its connection. This is what the
   * onConnect hook calls, and it never rejects. Also the seam the dev self-test drives.
   */
  async recoverAttachment(): Promise<void> {
    const index = this.generation;
    // Zotero invokes the callback *inside* the query opening the connection.
    // Never await that query's own probe, or an exclusive change waiting for
    // it. During replacement only the owner may reopen the file.
    if (!this.isReady() || index.checking || (index.changing && !index.accessing)) return;
    await useAttachment(index, async () => {
      try {
        await this.checkAttachment();
      } catch (e: any) {
        // Zotero 11 reserves a transaction before it waits for this connection.
        // inTransaction() can therefore be true before SQLite has run BEGIN.
        // Release a rejected attachment before a statement already waiting on
        // the connection resumes. If SQLite is actually busy, openIndex has
        // scheduled another attempt after the transaction. Never wait for it.
        if (index.rejected && Zotero.DB.inTransaction()) await this.releaseRejectedAttachment();
        this.logger.error(`onConnect re-attach failed: ${e?.message || e}`);
      }
    }, 'onConnect');
  }

  /** Share the probe and its outcome across stores, including failed attempts.
   * Publish the promise before calling Zotero, which can run onConnect inline. */
  protected checkAttachment(): Promise<void> {
    const index = this.generation;
    return index.checking ??= Promise.resolve().then(async () => {
      if (index.rejected || !await this.isAttachmentLive()) await this.reattachAfterConnectionLoss();
    }).finally(() => { index.checking = undefined; });
  }

  /**
   * Whether the zotseek schema is still attached to Zotero's connection.
   *
   * The ATTACH is bound to Zotero's underlying SQLite connection, which can be
   * recycled mid-session (a sync, a `database is locked` recovery, a backup).
   * When that happens the attachment is silently dropped while our `attached`
   * flag stays true, so every later query fails with `no such table:
   * zotseek.items`. On a large library the indexing run is long enough that
   * this happens reliably part-way through (issue #35).
   */
  private async isAttachmentLive(allowForeign = false): Promise<boolean> {
    const databases = await Zotero.DB.queryAsync('PRAGMA database_list');
    const attached = databases.find((db: any) => db.name === DB_NAME);
    if (!attached) return false;
    if (isCoreIndexPath(attached.file, this.getDbPath())) return true;
    if (allowForeign) return false;
    throw new Error('Another index is attached as zotseek');
  }

  /** A recycled connection should see the same, already migrated index. */
  private async reattachAfterConnectionLoss(): Promise<void> {
    await this.keepAttached(async () => {
      this.logger.warn('zotseek database attachment was lost; re-attaching...');
      this.attached = false;
      await this.openIndex(true);
      this.invalidateCache();
      this.logger.info('zotseek database re-attached successfully');
    });
  }

  private async openIndex(reconnecting = false): Promise<void> {
    const index = this.generation;
    // Sharing a path does not make the last failed validation successful.
    // Retry DETACH before reopening, even from a different store.
    if (index.rejected) {
      if (!Zotero.DB.inTransaction()) await this.releaseRejectedAttachment();
      if (index.rejected) throw new Error(index.rejected.message);
    }
    await this.attachDatabase();
    try {
      await this.prepareSchema(reconnecting);
    } catch (error) {
      index.rejected = { message: error instanceof Error ? error.message : String(error) };
      this.invalidateCache();
      // Host maintenance can write statistics to any attached file.
      if (Zotero.DB.inTransaction()) void this.detachAfterTransaction();
      else await this.releaseRejectedAttachment();
      throw error;
    }
  }

  private async prepareSchema(reconnecting: boolean): Promise<void> {
    const state = await inspectIndex('zotseek', !reconnecting);
    if (state === 'empty') {
      await Zotero.DB.executeTransaction(() => this.createTables());
    } else if (!reconnecting) {
      await this.createIndexes();
    }
  }

  /** Create the current schema only in a new, empty index. */
  private async createTables(): Promise<void> {
    await Zotero.DB.queryAsync(`
      CREATE TABLE IF NOT EXISTS ${DB_NAME}.metadata (key TEXT PRIMARY KEY, value TEXT)
    `);
    await Zotero.DB.queryAsync(`
      CREATE TABLE IF NOT EXISTS ${DB_NAME}.items (
        item_pk INTEGER PRIMARY KEY AUTOINCREMENT,
        library_key TEXT NOT NULL,
        item_key TEXT NOT NULL,
        title TEXT NOT NULL,
        abstract TEXT,
        model_id TEXT NOT NULL,
        indexed_at TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        was_truncated INTEGER NOT NULL DEFAULT 0,
        pages_indexed INTEGER NOT NULL DEFAULT 0,
        pages_total INTEGER NOT NULL DEFAULT 0,
        UNIQUE(library_key, item_key)
      )
    `);

    await Zotero.DB.queryAsync(`
      CREATE TABLE IF NOT EXISTS ${DB_NAME}.chunks (
        item_pk INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        model_id TEXT NOT NULL,
        chunk_text TEXT,
        text_source TEXT NOT NULL,
        embedding TEXT NOT NULL,
        page_number INTEGER,
        paragraph_index INTEGER,
        start_char INTEGER,
        end_char INTEGER,
        bbox TEXT,
        note_key TEXT,
        attachment_key TEXT,
        PRIMARY KEY (item_pk, chunk_index, model_id),
        FOREIGN KEY (item_pk) REFERENCES items(item_pk) ON DELETE CASCADE
      )
    `);

    await Zotero.DB.queryAsync(`
      CREATE TABLE IF NOT EXISTS ${DB_NAME}.item_models (
        item_pk INTEGER NOT NULL,
        model_id TEXT NOT NULL,
        indexed_at TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        was_truncated INTEGER NOT NULL DEFAULT 0,
        pages_indexed INTEGER NOT NULL DEFAULT 0,
        pages_total INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (item_pk, model_id),
        FOREIGN KEY (item_pk) REFERENCES items(item_pk) ON DELETE CASCADE
      )
    `);

    await Zotero.DB.queryAsync(`
      CREATE TABLE IF NOT EXISTS ${DB_NAME}.orphan_items (
        item_pk INTEGER PRIMARY KEY,
        library_key TEXT NOT NULL,
        item_key TEXT NOT NULL,
        detected_at TEXT NOT NULL,
        reason TEXT NOT NULL
      )
    `);

    await this.createIndexes();
    await stampCore('zotseek');
  }

  /**
   * Create indexes for items and chunks tables
   */
  private async createIndexes(): Promise<void> {
    // Identity lookup (library_key, item_key) → item_pk. The UNIQUE constraint
    // on items already provides this, but an explicit index helps query planners.
    await Zotero.DB.queryAsync(`
      CREATE INDEX IF NOT EXISTS ${DB_NAME}.idx_items_identity
      ON items(library_key, item_key)
    `);

    await Zotero.DB.queryAsync(`
      CREATE INDEX IF NOT EXISTS ${DB_NAME}.idx_items_library_key
      ON items(library_key)
    `);

    await Zotero.DB.queryAsync(`
      CREATE INDEX IF NOT EXISTS ${DB_NAME}.idx_items_content_hash
      ON items(content_hash)
    `);

    await Zotero.DB.queryAsync(`
      CREATE INDEX IF NOT EXISTS ${DB_NAME}.idx_chunks_item_pk
      ON chunks(item_pk)
    `);

    await Zotero.DB.queryAsync(`
      CREATE INDEX IF NOT EXISTS ${DB_NAME}.idx_chunks_page_number
      ON chunks(page_number)
    `);

    await Zotero.DB.queryAsync(`
      CREATE INDEX IF NOT EXISTS ${DB_NAME}.idx_orphan_items_identity
      ON orphan_items(library_key, item_key)
    `);
  }

  /**
   * Convert embedding array to base64 string for storage
   * Stores raw Float32Array bytes as base64 (4096 bytes for 768 dims vs ~15000 JSON)
   */
  private embeddingToBase64(embedding: number[]): string {
    const float32 = new Float32Array(embedding);
    const bytes = new Uint8Array(float32.buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  /**
   * Convert stored string back to embedding array
   * Handles both base64 (v5+) and legacy JSON TEXT (v4 and earlier)
   */
  private base64ToEmbedding(data: string): number[] {
    if (!data) {
      this.logger.error('base64ToEmbedding received null/undefined data');
      return [];
    }

    try {
      // Detect format: JSON starts with '[', base64 does not
      if (data.startsWith('[')) {
        // Legacy JSON format
        const parsed = JSON.parse(data);
        if (!Array.isArray(parsed)) {
          this.logger.error('base64ToEmbedding: JSON parsed to non-array');
          return [];
        }
        return parsed;
      }

      // Base64 format
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const float32 = new Float32Array(bytes.buffer);
      return Array.from(float32);
    } catch (e) {
      this.logger.error(`base64ToEmbedding failed: ${e}`);
      return [];
    }
  }

  /**
   * Convert a joined items+chunks row into a PaperEmbedding.
   * Resolves the local Zotero itemId on the fly via the identity resolver.
   */
  private rowToEmbedding(row: {
    itemPk: number;
    libraryKey: string;
    itemKey: string;
    title: string;
    abstract?: string | null;
    modelId: string;
    indexedAt: string;
    contentHash: string;
    chunkIndex: number;
    chunkText?: string | null;
    textSource: string;
    embedding: string;
    pageNumber?: number | null;
    paragraphIndex?: number | null;
    startChar?: number | null;
    endChar?: number | null;
    bbox?: string | null;
    noteKey?: string | null;
    attachmentKey?: string | null;
  }): PaperEmbedding {
    const itemId = localItemIDFromIdentity({
      libraryKey: row.libraryKey,
      itemKey: row.itemKey,
    }) ?? undefined;
    const libraryId = localLibraryIDFromKey(row.libraryKey) ?? undefined;

    // Metadata summaries in older indexes used a synthetic page 1.
    const document = DOCUMENT_TEXT_SOURCES.has(row.textSource);
    return {
      itemPk: row.itemPk,
      libraryKey: row.libraryKey,
      itemKey: row.itemKey,
      itemId,
      libraryId,
      chunkIndex: row.chunkIndex,
      title: row.title,
      abstract: row.abstract || undefined,
      chunkText: row.chunkText || undefined,
      textSource: (row.textSource as TextSourceType) || 'abstract',
      embedding: this.base64ToEmbedding(row.embedding),
      modelId: row.modelId,
      indexedAt: row.indexedAt,
      contentHash: row.contentHash,
      pageNumber: document && row.pageNumber != null ? Number(row.pageNumber) : undefined,
      paragraphIndex: document && row.paragraphIndex != null ? Number(row.paragraphIndex) : undefined,
      startChar: row.startChar != null ? Number(row.startChar) : undefined,
      endChar: row.endChar != null ? Number(row.endChar) : undefined,
      bbox: row.bbox || undefined,
      noteKey: row.noteKey || undefined,
      attachmentKey: row.attachmentKey || undefined,
    };
  }

  /**
   * Resolve (library_key, item_key) to an existing item_pk, or create a new
   * row in items if absent. Updates item-level metadata on UPSERT.
   *
   */
  private async getOrCreateItemPk(meta: {
    libraryKey: string;
    itemKey: string;
    title: string;
    abstract?: string | null;
    modelId: string;
    indexedAt: string;
    contentHash: string;
    wasTruncated?: boolean;
    pagesIndexed?: number;
    pagesTotal?: number;
  }): Promise<number> {
    // Try to find existing
    const existing = await Zotero.DB.valueQueryAsync(
      `SELECT item_pk FROM ${DB_NAME}.items WHERE library_key = ? AND item_key = ?`,
      [meta.libraryKey, meta.itemKey]
    );

    if (existing && Number(existing) > 0) {
      // Update metadata in case it changed (re-index path)
      await Zotero.DB.queryAsync(`
        UPDATE ${DB_NAME}.items
        SET title = ?, abstract = ?, model_id = ?, indexed_at = ?,
            content_hash = ?, was_truncated = ?, pages_indexed = ?, pages_total = ?
        WHERE item_pk = ?
      `, [
        meta.title, meta.abstract ?? null, meta.modelId, meta.indexedAt,
        meta.contentHash,
        meta.wasTruncated ? 1 : 0,
        meta.pagesIndexed ?? 0,
        meta.pagesTotal ?? 0,
        Number(existing)
      ]);
      return Number(existing);
    }

    // Insert new
    await Zotero.DB.queryAsync(`
      INSERT INTO ${DB_NAME}.items
        (library_key, item_key, title, abstract, model_id, indexed_at,
         content_hash, was_truncated, pages_indexed, pages_total)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      meta.libraryKey, meta.itemKey, meta.title, meta.abstract ?? null,
      meta.modelId, meta.indexedAt, meta.contentHash,
      meta.wasTruncated ? 1 : 0, meta.pagesIndexed ?? 0, meta.pagesTotal ?? 0
    ]);
    return this.insertedItemPk(meta.libraryKey, meta.itemKey);
  }

  /** Zotero's own FTS writes can change the connection's last insert ID
   * between two awaits. Resolve the row by its unique, stable identity. */
  private async insertedItemPk(libraryKey: string, itemKey: string): Promise<number> {
    const pk = Number(await Zotero.DB.valueQueryAsync(
      `SELECT item_pk FROM ${DB_NAME}.items WHERE library_key = ? AND item_key = ?`,
      [libraryKey, itemKey]
    ));
    if (!Number.isSafeInteger(pk) || pk < 1) throw new Error('Inserted index item could not be resolved');
    return pk;
  }

  /**
   * Upsert a row in item_models for the given item_pk + model.
   * Called by put() and putBatch() after getOrCreateItemPk() so that
   * per-(item, model) indexing status is always kept current.
   */
  private async upsertItemModel(itemPk: number, m: {
    modelId: string; indexedAt: string; contentHash: string;
    wasTruncated?: boolean; pagesIndexed?: number; pagesTotal?: number;
  }): Promise<void> {
    await Zotero.DB.queryAsync(`
      INSERT OR REPLACE INTO ${DB_NAME}.item_models
        (item_pk, model_id, indexed_at, content_hash, was_truncated, pages_indexed, pages_total)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [itemPk, m.modelId, m.indexedAt, m.contentHash,
        m.wasTruncated ? 1 : 0, m.pagesIndexed ?? 0, m.pagesTotal ?? 0]);
  }

  /**
   * Check whether an item is indexed by stable identity.
   */
  async isIndexedByIdentity(libraryKey: string, itemKey: string): Promise<boolean> {
    await this.ensureInit();
    return this.access(async () => {
      try {
        // Model-aware: "indexed" means indexed for the ACTIVE model. An item with
        // only other-model coverage is treated as not-yet-indexed so the normal
        // index paths (Index Library, auto-index) backfill the active model,
        // consistent with partitioned search. (Final review #37 Finding 3.)
        const result = await Zotero.DB.valueQueryAsync(
          `SELECT 1 FROM ${DB_NAME}.items i
           JOIN ${DB_NAME}.item_models im ON i.item_pk = im.item_pk
           WHERE i.library_key = ? AND i.item_key = ? AND im.model_id = ? LIMIT 1`,
          [libraryKey, itemKey, getActiveModelId()]
        );
        return result === 1;
      } catch (e) {
        this.logger.error(`isIndexedByIdentity(${libraryKey}, ${itemKey}): ${e}`);
        return false;
      }
    });
  }

  async getChunkCountByIdentity(libraryKey: string, itemKey: string): Promise<number> {
    await this.ensureInit();
    return this.access(async () => {
      try {
        const result = await Zotero.DB.valueQueryAsync(`
          SELECT COUNT(*) FROM ${DB_NAME}.chunks c
          INNER JOIN ${DB_NAME}.items i ON c.item_pk = i.item_pk
          WHERE i.library_key = ? AND i.item_key = ?
        `, [libraryKey, itemKey]);
        return Number(result) || 0;
      } catch (e) {
        return 0;
      }
    });
  }

  /**
   * Whether an item's content has changed since it was last indexed.
   *
   * @param modelId When given, the comparison is against the hash stored for
   *   THAT model in item_models. `items.content_hash` only records whichever
   *   model wrote last, so without this an item indexed under model A and then
   *   switched to model B would report "no re-index needed" while having no
   *   chunks under B at all. Callers that gate a write on this must pass the
   *   model they are about to write.
   */
  async needsReindexByIdentity(
    libraryKey: string,
    itemKey: string,
    contentHash: string,
    modelId?: string
  ): Promise<boolean> {
    await this.ensureInit();
    if (modelId) {
      const storedForModel = await this.readValue(
        `SELECT im.content_hash FROM ${DB_NAME}.item_models im
         JOIN ${DB_NAME}.items i ON i.item_pk = im.item_pk
         WHERE i.library_key = ? AND i.item_key = ? AND im.model_id = ?`,
        [libraryKey, itemKey, modelId]
      );
      if (!storedForModel) return true;  // not indexed under this model
      return String(storedForModel) !== contentHash;
    }
    const stored = await this.readValue(
      `SELECT content_hash FROM ${DB_NAME}.items WHERE library_key = ? AND item_key = ?`,
      [libraryKey, itemKey]
    );
    if (!stored) return true;          // not indexed at all
    return String(stored) !== contentHash;
  }

  /**
   * Store a paper embedding (single chunk).
   *
   * Requires stable identity (libraryKey + itemKey) on the embedding.
   */
  async put(embedding: PaperEmbedding): Promise<void> {
    await this.ensureInit();

    if (!embedding.libraryKey || !embedding.itemKey) {
      throw new Error(`put: embedding missing libraryKey/itemKey identity`);
    }

    // Separate statements, no transaction: a failure part-way has still written.
    return this.invalidatingWrite(async () => {
      const itemPk = await this.getOrCreateItemPk({
        libraryKey: embedding.libraryKey,
        itemKey: embedding.itemKey,
        title: embedding.title,
        abstract: embedding.abstract,
        modelId: embedding.modelId,
        indexedAt: embedding.indexedAt,
        contentHash: embedding.contentHash,
        wasTruncated: embedding.wasTruncated,
        pagesIndexed: embedding.pagesIndexed,
        pagesTotal: embedding.pagesTotal,
      });

      const embeddingStr = this.embeddingToBase64(embedding.embedding);
      const chunkIndex = embedding.chunkIndex ?? 0;

      await this.upsertItemModel(itemPk, {
        modelId: embedding.modelId, indexedAt: embedding.indexedAt, contentHash: embedding.contentHash,
        wasTruncated: embedding.wasTruncated, pagesIndexed: embedding.pagesIndexed, pagesTotal: embedding.pagesTotal,
      });

      await Zotero.DB.queryAsync(`
        INSERT OR REPLACE INTO ${DB_NAME}.chunks
        (${CHUNK_COLUMNS.join(', ')}) VALUES ${CHUNK_VALUES}
      `, chunkParameters(itemPk, embedding, embeddingStr));

      this.logger.debug(`Stored chunk for (${embedding.libraryKey}, ${embedding.itemKey}) idx=${chunkIndex}`);
    });
  }

  /**
   * Store multiple embeddings in a batch using transaction.
   *
   * Resolves all unique (libraryKey, itemKey) identities to item_pks first
   * (dedup'd in-process), then writes chunks pointing at those pks.
   *
   * @param options.replaceItems Re-index semantics: each item in the batch has
   *   its existing chunks for the same model deleted before the new ones are
   *   written, inside this method's transaction. Doing the delete outside is
   *   not safe on a re-index path — an interruption between the delete and the
   *   write (a crash, a quit, a dropped ATTACH, a throwing insert) would leave
   *   the item with no chunks at all. `item_models` is deliberately left alone:
   *   the write re-upserts it, so an aborted transaction changes nothing.
   * @param options.preserveDocumentFor Keep the selected items' body passages in
   *   place while replacing its summary and notes. Collisions abort the batch.
   * @param options.skipItemModelsFor `${libraryKey}|${itemKey}` keys whose
   *   chunks are written without an item_models upsert (#53): an item indexed
   *   for the first time with a failed chunk keeps its good chunks searchable
   *   but still counts as not indexed, so the next run retries it.
   */
  async putBatch(
    embeddings: PaperEmbedding[],
    options?: BatchOptions
  ): Promise<void> {
    await this.ensureInit();
    if (embeddings.length === 0) return;

    this.logger.info(`Storing ${embeddings.length} embeddings...`);
    const idents = new Set(embeddings.map(e => `${e.libraryKey}|${e.itemKey}`));
    this.logger.info(`Storing embeddings for ${idents.size} unique items`);

    const withLocation = embeddings.filter(e => e.pageNumber != null).length;
    if (withLocation > 0) {
      this.logger.info(`${withLocation}/${embeddings.length} chunks have location data`);
    }

    await this.invalidatingTransaction(async () => {
      // Resolve all unique items to item_pks (insert-or-update)
      const pkByIdent = new Map<string, number>();
      const seenModels = new Set<string>();
      for (const e of embeddings) {
        if (!e.libraryKey || !e.itemKey) {
          throw new Error('putBatch: embedding missing libraryKey/itemKey');
        }
        const key = `${e.libraryKey}|${e.itemKey}`;
        // Resolve the identity once, but record coverage for every model
        // contributing passages to this item in the transaction.
        const pair = `${key}|${e.modelId}`;
        if (seenModels.has(pair)) continue;
        seenModels.add(pair);
        const pk = pkByIdent.get(key) ?? await this.getOrCreateItemPk({
          libraryKey: e.libraryKey,
          itemKey: e.itemKey,
          title: e.title,
          abstract: e.abstract,
          modelId: e.modelId,
          indexedAt: e.indexedAt,
          contentHash: e.contentHash,
          wasTruncated: e.wasTruncated,
          pagesIndexed: e.pagesIndexed,
          pagesTotal: e.pagesTotal,
        });
        // #53: an item with a failed chunk gets its good chunks but no
        // item_models row, so it still counts as not indexed and is retried.
        if (!options?.skipItemModelsFor?.has(key)) {
          await this.upsertItemModel(pk, {
            modelId: e.modelId, indexedAt: e.indexedAt, contentHash: e.contentHash,
            wasTruncated: e.wasTruncated, pagesIndexed: e.pagesIndexed, pagesTotal: e.pagesTotal,
          });
        }
        pkByIdent.set(key, pk);
      }

      // Delete only the rows being replaced, once per item and model.
      if (options?.replaceItems) {
        const replaced = new Set<string>();
        for (const e of embeddings) {
          const pk = pkByIdent.get(`${e.libraryKey}|${e.itemKey}`);
          if (!pk) continue;
          const replaceKey = `${pk}|${e.modelId}`;
          if (replaced.has(replaceKey)) continue;
          replaced.add(replaceKey);
          const keep = options.preserveDocumentFor?.has(`${e.libraryKey}|${e.itemKey}`);
          await Zotero.DB.queryAsync(
            `DELETE FROM ${DB_NAME}.chunks WHERE item_pk = ? AND model_id = ?
             ${keep ? `AND text_source NOT IN (${DOCUMENT_PARAMS})` : ''}`,
            [pk, e.modelId, ...(keep ? DOCUMENT_SOURCES : [])]
          );
        }
      }

      // Keep the entire replacement atomic. Bound each statement to 480
      // parameters and encode only the batch about to be written.
      for (let start = 0; start < embeddings.length; start += CHUNK_BATCH_SIZE) {
        const batch = embeddings.slice(start, start + CHUNK_BATCH_SIZE);
        const params = batch.flatMap(e => {
          const key = `${e.libraryKey}|${e.itemKey}`;
          const itemPk = pkByIdent.get(key);
          if (!itemPk) throw new Error(`putBatch: lost pk for ${key}`);
          return chunkParameters(itemPk, e, this.embeddingToBase64(e.embedding));
        });
        // On a partial replacement, a collision with a retained passage
        // must roll back the checkpoint, including the metadata changes.
        const insert = options?.preserveDocumentFor?.size ? 'INSERT' : 'INSERT OR REPLACE';
        await Zotero.DB.queryAsync(
          `${insert} INTO ${DB_NAME}.chunks
           (${CHUNK_COLUMNS.join(', ')}) VALUES ${batch.map(() => CHUNK_VALUES).join(',')}`,
          params);
      }
    });
    this.logger.info(`Stored ${embeddings.length} embeddings`);
  }

  private invalidatingWrite(write: () => Promise<void>): Promise<void> {
    const commit = async () => {
      try {
        await write();
      } finally {
        // Publish the revision before waking readers, even on rollback.
        this.invalidateCache();
      }
    };
    return this.keepAttached(() => withIndexWrite(this.generation, () => this.access(commit)));
  }

  private invalidatingTransaction(body: () => Promise<void>): Promise<void> {
    return this.invalidatingWrite(() => Zotero.DB.executeTransaction(async () => {
      // Zotero may have queued this transaction across a reconnect.
      this.requireRunning();
      await this.checkAttachment();
      this.requireRunning();
      return body();
    }));
  }

  /**
   * Delete all chunks AND the item row for a given stable identity.
   * Return true only if the transaction removed an item row.
   *
   * SQLite foreign-key enforcement is OFF by default in Zotero's DB
   * connection, so we cannot rely on `ON DELETE CASCADE`. We delete
   * chunks explicitly inside a transaction.
   */
  async deleteItem(libraryKey: string, itemKey: string, condition?: 'if-trashed'): Promise<boolean> {
    await this.ensureInit();

    const pk = await this.readValue(
      `SELECT item_pk FROM ${DB_NAME}.items WHERE library_key = ? AND item_key = ?`,
      [libraryKey, itemKey]
    );
    if (!pk || Number(pk) <= 0) {
      this.logger.debug(`deleteItem: no item for (${libraryKey}, ${itemKey})`);
      return false;
    }

    let removed = false;
    await this.invalidatingTransaction(async () => {
      // Check the committed host state only after the queued write has entered
      // Zotero's transaction. The cached item can reflect an unsaved edit.
      if (condition === 'if-trashed') {
        const libraryID = localLibraryIDFromKey(libraryKey);
        if (libraryID == null || !await Zotero.DB.valueQueryAsync(
          `SELECT 1 FROM main.items i JOIN main.deletedItems d USING (itemID)
           WHERE i.libraryID = ? AND i.key = ?`, [libraryID, itemKey]
        )) return;
      }
      await Zotero.DB.queryAsync(
        `DELETE FROM ${DB_NAME}.chunks WHERE item_pk = ?`,
        [Number(pk)]
      );
      await Zotero.DB.queryAsync(
        `DELETE FROM ${DB_NAME}.item_models WHERE item_pk = ?`,
        [Number(pk)]
      );
      await Zotero.DB.queryAsync(
        `DELETE FROM ${DB_NAME}.items WHERE item_pk = ?`,
        [Number(pk)]
      );
      removed = Number(await Zotero.DB.valueQueryAsync('SELECT changes()')) === 1;
      await Zotero.DB.queryAsync(
        `DELETE FROM ${DB_NAME}.orphan_items WHERE item_pk = ?`,
        [Number(pk)]
      );
    });

    if (removed) this.logger.debug(`Deleted item (${libraryKey}, ${itemKey})`);
    return removed;
  }

  /**
   * Delete only the chunks for an item, preserving the items row.
   * When modelId is provided, scopes the delete to that model only so
   * re-indexing one model does not wipe other models' chunks.
   * When omitted, deletes all chunks for the item (original behaviour).
   */
  async deleteChunksForItem(libraryKey: string, itemKey: string, modelId?: string): Promise<void> {
    await this.ensureInit();
    const pk = await this.readValue(
      `SELECT item_pk FROM ${DB_NAME}.items WHERE library_key = ? AND item_key = ?`,
      [libraryKey, itemKey]
    );
    if (!pk || Number(pk) <= 0) return;
    await this.invalidatingTransaction(async () => {
      if (modelId) {
        await Zotero.DB.queryAsync(
          `DELETE FROM ${DB_NAME}.chunks WHERE item_pk = ? AND model_id = ?`, [Number(pk), modelId]);
        await Zotero.DB.queryAsync(
          `DELETE FROM ${DB_NAME}.item_models WHERE item_pk = ? AND model_id = ?`, [Number(pk), modelId]);
      } else {
        // No model given: fully unindex the item, so drop its item_models rows too
        // (otherwise getCoverage would still count it as covered with no chunks left).
        await Zotero.DB.queryAsync(
          `DELETE FROM ${DB_NAME}.chunks WHERE item_pk = ?`,
          [Number(pk)]
        );
        await Zotero.DB.queryAsync(
          `DELETE FROM ${DB_NAME}.item_models WHERE item_pk = ?`,
          [Number(pk)]
        );
      }
    });
  }

  /** @deprecated Use deleteItem(libraryKey, itemKey). Resolves identity via the resolver. */
  async delete(itemId: number): Promise<boolean> {
    await this.ensureInit();
    const item = Zotero.Items.get(itemId);
    if (!item) {
      this.logger.warn(`delete(${itemId}): item not in Zotero`);
      return false;
    }
    const id = identityFromItem(item);
    if (!id) return false;
    return this.deleteItem(id.libraryKey, id.itemKey);
  }

  /** @deprecated Use deleteChunksForItem(libraryKey, itemKey). */
  async deleteItemChunks(itemId: number, modelId?: string): Promise<void> {
    const item = Zotero.Items.get(itemId);
    if (!item) return;
    const id = identityFromItem(item);
    if (!id) return;
    return this.deleteChunksForItem(id.libraryKey, id.itemKey, modelId);
  }

  /** Read related columns in one statement together. */
  private async readRows(
    sql: string, params: (number | string)[], visit: (column: (index: number) => any) => void,
    revision?: number,
  ): Promise<void> {
    await this.access(() => Zotero.DB.queryAsync(sql, params, {
      onRow: (row: any) => visit(index => row.getResultByIndex(index)),
    }), revision);
  }

  /**
   * What the store holds for one item under one model: the hash it was
   * indexed at and its chunks counted by text_source. A partial write has
   * chunks without a coverage row. A model with neither has no profile.
   */
  async getItemChunkProfile(libraryKey: string, itemKey: string, modelId: string): Promise<StoredItemProfile | null> {
    await this.ensureInit();
    const sourceCounts: Record<string, number> = {};
    let contentHash: string | null = null;
    let found = false;
    let chunkCount = 0;
    let nullNoteKeyCount = 0;
    let pdfKey: string | undefined;
    let partial = false;
    await this.readRows(
      `SELECT im.content_hash, c.text_source, COUNT(c.chunk_index),
              SUM(CASE WHEN c.text_source = 'note' AND c.note_key IS NULL THEN 1 ELSE 0 END),
              MAX(CASE WHEN c.page_number > 0 THEN c.attachment_key END)
       FROM ${DB_NAME}.items i
       LEFT JOIN ${DB_NAME}.item_models im ON im.item_pk = i.item_pk AND im.model_id = ?
       LEFT JOIN ${DB_NAME}.chunks c ON c.item_pk = i.item_pk AND c.model_id = ?
       WHERE i.library_key = ? AND i.item_key = ?
         AND (im.item_pk IS NOT NULL OR c.item_pk IS NOT NULL)
       GROUP BY im.content_hash, c.text_source`,
      [modelId, modelId, libraryKey, itemKey], column => {
        found = true;
        partial = column(0) == null;
        contentHash = column(0) || null;
        if (column(1) === null) return;
        const count = Number(column(2));
        sourceCounts[column(1)] = count;
        chunkCount += count;
        nullNoteKeyCount += Number(column(3));
        if (DOCUMENT_TEXT_SOURCES.has(column(1)) && column(4)) pdfKey = column(4);
      });
    return found ? { contentHash, sourceCounts, chunkCount, nullNoteKeyCount, pdfKey, partial } : null;
  }

  /** Completed items by default, plus pending first passes for repair. */
  async listIndexedIdentities(modelId: string, includePartial = false): Promise<Array<{ libraryKey: string; itemKey: string }>> {
    if (!includePartial) return this.identitiesByCoverage(modelId, true);
    await this.ensureInit();
    const rows: Array<{ libraryKey: string; itemKey: string }> = [];
    await this.readRows(`SELECT i.library_key, i.item_key ${REPAIR_ITEMS} ORDER BY i.item_pk`,
      [modelId, modelId], col => rows.push({ libraryKey: col(0), itemKey: col(1) }));
    return rows;
  }

  private async identitiesByCoverage(modelId: string, covered: boolean) {
    await this.ensureInit();
    const rows: Array<{ libraryKey: string; itemKey: string }> = [];
    await this.readRows(
      `SELECT i.library_key, i.item_key FROM ${DB_NAME}.items i
       WHERE i.library_key != 'orphan' AND ${covered ? '' : 'NOT'} EXISTS (
         SELECT 1 FROM ${DB_NAME}.item_models im WHERE im.item_pk = i.item_pk AND im.model_id = ?
       ) ORDER BY i.item_pk`,
      [modelId], column => rows.push({ libraryKey: column(0), itemKey: column(1) }));
    return rows;
  }

  /**
   * How many items indexed under the model hold document text (content,
   * methods, findings or fulltext chunks): the Full Document items, which are
   * the costly part of a repair pass.
   */
  async countIndexedItemsWithDocumentText(modelId: string): Promise<number> {
    await this.ensureInit();
    const n = await this.readValue(
      `SELECT COUNT(DISTINCT c.item_pk) FROM ${DB_NAME}.chunks c
         JOIN ${DB_NAME}.item_models im ON im.item_pk = c.item_pk AND im.model_id = c.model_id
         JOIN ${DB_NAME}.items i ON i.item_pk = c.item_pk
        WHERE c.model_id = ? AND i.library_key != 'orphan'
          AND c.text_source IN ('content', 'methods', 'findings', 'fulltext')`,
      [modelId]
    );
    return Number(n) || 0;
  }

  /** Count the same identities that the corresponding listing will return. */
  async countIndexedItems(modelId: string, includePartial = false): Promise<number> {
    await this.ensureInit();
    if (includePartial) {
      return Number(await this.readValue(`SELECT COUNT(*) ${REPAIR_ITEMS}`, [modelId, modelId]));
    }
    const n = await this.readValue(
      `SELECT COUNT(*) FROM ${DB_NAME}.item_models im JOIN ${DB_NAME}.items i ON i.item_pk = im.item_pk
        WHERE im.model_id = ? AND i.library_key != 'orphan'`,
      [modelId]
    );
    return Number(n) || 0;
  }

  async getItemsMissingModel(modelId: string): Promise<Array<{ libraryKey: string; itemKey: string }>> {
    return this.identitiesByCoverage(modelId, false);
  }

  /**
   * Get all chunks for a specific item by local Zotero item ID.
   * @deprecated Use getItemChunksByIdentity(libraryKey, itemKey).
   */
  async getItemChunks(itemId: number): Promise<PaperEmbedding[]> {
    const item = Zotero.Items.get(itemId);
    if (!item) return [];
    const id = identityFromItem(item);
    if (!id) return [];
    return this.getItemChunksByIdentity(id.libraryKey, id.itemKey);
  }

  /**
   * Get all chunks for a specific item by stable identity.
   * Only returns chunks for the currently active embedding model, so
   * find_similar source vectors always match the candidate model.
   */
  async getItemChunksByIdentity(libraryKey: string, itemKey: string): Promise<PaperEmbedding[]> {
    return this.readEmbeddings('i.library_key = ? AND i.item_key = ? AND c.model_id = ?',
      [libraryKey, itemKey, getActiveModelId()]);
  }

  /** Reuse the active model's document in place, even with its PDF offline.
   * Change detection uses passage order, text, source keys and pages. */
  async getStoredDocument(libraryKey: string, itemKey: string, modelId: string): Promise<StoredDocument | null> {
    await this.ensureInit();
    const passages: StoredDocument['passages'] = [];
    let status: Omit<StoredDocument, 'passages'> | undefined;
    await this.readRows(
      `SELECT c.chunk_index, c.chunk_text, im.was_truncated, im.pages_indexed, im.pages_total,
              c.attachment_key, c.page_number, im.content_hash
       FROM ${DB_NAME}.items i JOIN ${DB_NAME}.chunks c USING(item_pk)
       LEFT JOIN ${DB_NAME}.item_models im ON im.item_pk = c.item_pk AND im.model_id = c.model_id
       WHERE i.library_key = ? AND i.item_key = ? AND c.model_id = ?
         AND c.text_source IN (${DOCUMENT_PARAMS}) ORDER BY c.chunk_index`,
      [libraryKey, itemKey, modelId, ...DOCUMENT_SOURCES], col => {
        status ??= {
          wasTruncated: !!col(2), pagesIndexed: Number(col(3)), pagesTotal: Number(col(4)),
          partial: col(7) == null, retrySnapshot: col(7) === '',
        };
        passages.push({ index: Number(col(0)), text: col(1) ?? '',
          attachmentKey: col(5) || undefined, pageNumber: col(6) ?? undefined });
      });
    return status ? { ...status, passages } : null;
  }

  /** Re-indexing needs only the stored text and its matching vector. */
  async getChunkTextEmbeddings(
    libraryKey: string,
    itemKey: string,
    modelId: string,
    omitDocument = false
  ): Promise<Map<string, number[]>> {
    await this.ensureInit();
    const out = new Map<string, number[]>();
    await this.readRows(
      `SELECT c.chunk_text, c.embedding FROM ${DB_NAME}.items i
       JOIN ${DB_NAME}.chunks c ON c.item_pk = i.item_pk
       WHERE i.library_key = ? AND i.item_key = ? AND c.model_id = ?
         ${omitDocument ? `AND c.text_source NOT IN (${DOCUMENT_PARAMS})` : ''}
       ORDER BY c.chunk_index`,
      [libraryKey, itemKey, modelId, ...(omitDocument ? DOCUMENT_SOURCES : [])], column => {
        const text = column(0);
        if (typeof text === 'string' && text) out.set(text, this.base64ToEmbedding(column(1)));
      });
    return out;
  }

  /**
   * Get the summary embedding (chunk_index=0) for a specific item.
   * @deprecated Use getByIdentity(libraryKey, itemKey).
   */
  async get(itemId: number): Promise<PaperEmbedding | undefined> {
    const item = Zotero.Items.get(itemId);
    if (!item) return undefined;
    const id = identityFromItem(item);
    if (!id) return undefined;
    return this.getByIdentity(id.libraryKey, id.itemKey);
  }

  /**
   * Get the summary chunk for an item by stable identity. Falls back to the
   * lowest-indexed chunk when no chunk_index=0 row exists.
   */
  async getByIdentity(libraryKey: string, itemKey: string): Promise<PaperEmbedding | undefined> {
    const rows = await this.readEmbeddings('i.library_key = ? AND i.item_key = ? AND c.model_id = ?',
      [libraryKey, itemKey, getActiveModelId()], true);
    return rows[0];
  }

  /** @deprecated Use getItemChunksByIdentity for identity-keyed lookups. */
  async getChunk(itemId: number, chunkIndex: number): Promise<PaperEmbedding | undefined> {
    const item = Zotero.Items.get(itemId);
    const id = item && identityFromItem(item);
    if (!id) return undefined;
    const rows = await this.readEmbeddings(
      'i.library_key = ? AND i.item_key = ? AND c.model_id = ? AND c.chunk_index = ?',
      [id.libraryKey, id.itemKey, getActiveModelId(), chunkIndex]);
    return rows[0];
  }

  /** Full records for source items and diagnostics. Search candidates use the lean cache. */
  private async readEmbeddings(
    where: string, params: (number | string)[], firstOnly = false,
  ): Promise<PaperEmbedding[]> {
    const revision = this.generation.value;
    await this.ensureInit();
    checkGeneration(this.generation, revision);
    const rows: PaperEmbedding[] = [];
    await this.readRows(
      `SELECT i.item_pk, i.library_key, i.item_key, i.title, i.abstract, i.indexed_at, i.content_hash,
              c.model_id, c.chunk_index, c.chunk_text, c.text_source, c.embedding, c.page_number,
              c.paragraph_index, c.start_char, c.end_char, c.bbox, c.note_key, c.attachment_key
       FROM ${DB_NAME}.items i JOIN ${DB_NAME}.chunks c ON c.item_pk = i.item_pk
       WHERE ${where}
       ORDER BY c.item_pk, c.chunk_index, c.model_id ${firstOnly ? 'LIMIT 1' : ''}`,
      params, col => {
        rows.push(this.rowToEmbedding({
          itemPk: Number(col(0)), libraryKey: col(1), itemKey: col(2), title: col(3) || '',
          abstract: col(4), indexedAt: col(5), contentHash: col(6), modelId: col(7),
          chunkIndex: Number(col(8)), chunkText: col(9), textSource: col(10), embedding: col(11),
          pageNumber: col(12), paragraphIndex: col(13), startChar: col(14), endChar: col(15),
          bbox: col(16), noteKey: col(17), attachmentKey: col(18),
        }));
      });
    return rows;
  }

  /**
   * Fetch the text of the chunks that literally contain at least one of the
   * given query terms, restricted to the given items.
   *
   * This is what lets a keyword hit be represented by the passage that actually
   * holds the match instead of the passage nearest in vector space. The item
   * scope is not an optimisation, it is the reason the query is viable: this
   * library holds over 200,000 chunks and a `LIKE` across all of them takes
   * seconds, while `item_pk IN (...)` narrows the scan to the few dozen items
   * of one result page first.
   *
   * Every term is bound as a parameter and its `%`/`_` escaped, so a query
   * containing SQL-significant characters matches them literally and cannot
   * alter the statement.
   *
   * Returns a map keyed `${itemPk}:${chunkIndex}` -> chunk_text, holding only
   * chunks that matched. The count of distinct terms per chunk is computed by
   * `countMatchingTerms` on the caller's side, so the rule that decides which
   * passage wins stays in one pure, testable place.
   */
  async getChunkTextsContaining(
    itemPks: number[],
    terms: string[],
    modelId?: string
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (itemPks.length === 0 || terms.length === 0) return out;
    const revision = this.generation.value;
    await this.ensureInit();
    checkGeneration(this.generation, revision);

    const pks = Array.from(new Set(itemPks));
    const patterns = terms.map(escapeLikePattern);
    const model = modelId || getActiveModelId();

    const where =
      `WHERE model_id = ? AND item_pk IN (${pks.map(() => '?').join(',')})` +
      ` AND (${patterns.map(() => `chunk_text LIKE ? ESCAPE '\\'`).join(' OR ')})`;
    const tail = `FROM ${DB_NAME}.chunks ${where} ORDER BY item_pk, chunk_index LIMIT ${MAX_TERM_MATCH_CHUNKS}`;
    const params = [model, ...pks, ...patterns];

    try {
      let rows = 0;
      await this.readRows(`SELECT item_pk, chunk_index, chunk_text ${tail}`, params, col => {
        rows++;
        const text = col(2);
        if (typeof text === 'string' && text) out.set(`${col(0)}:${col(1)}`, text);
      }, revision);
      if (rows >= MAX_TERM_MATCH_CHUNKS) {
        this.logger.debug(`getChunkTextsContaining(): hit the ${MAX_TERM_MATCH_CHUNKS}-chunk cap`);
      }
    } catch (e) {
      checkGeneration(this.generation, revision);
      // Best effort: without the term counts the caller falls back to ranking
      // those chunks by similarity alone, which is the old behaviour.
      this.logger.debug(`getChunkTextsContaining() failed (non-fatal): ${e}`);
      return new Map();
    }

    return out;
  }

  /**
   * Batch-fetch chunk text for a set of (item_pk, chunk_index) pairs, under one
   * model (the active one by default): each model cuts its passages differently,
   * so the pair alone does not identify a passage.
   *
   * Returns a map keyed by `${itemPk}:${chunkIndex}` -> chunk_text. Used to
   * enrich the small set of visible search results with a snippet, without
   * loading chunk text into the global embedding cache. Missing/empty chunks
   * are simply absent from the returned map.
   */
  async getChunkTexts(
    pairs: Array<{ itemPk: number; chunkIndex: number }>,
    modelId?: string
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (pairs.length === 0) return out;
    const revision = this.generation.value;
    await this.ensureInit();
    const model = modelId || getActiveModelId();

    // De-duplicate pairs (same chunk can back several results in some modes).
    const unique = new Map<string, { itemPk: number; chunkIndex: number }>();
    for (const p of pairs) unique.set(`${p.itemPk}:${p.chunkIndex}`, p);

    const entries = Array.from(unique.values());
    // Each pair probes the complete primary key. 801 parameters at most.
    for (let start = 0; start < entries.length; start += 400) {
      checkGeneration(this.generation, revision);
      const batch = entries.slice(start, start + 400);
      await this.readRows(
        `SELECT c.item_pk, c.chunk_index, c.chunk_text
         FROM (VALUES ${batch.map(() => '(?, ?)').join(',')}) AS wanted
         JOIN ${DB_NAME}.chunks c ON c.item_pk = wanted.column1 AND c.chunk_index = wanted.column2
         WHERE c.model_id = ?`,
        [...batch.flatMap(p => [p.itemPk, p.chunkIndex]), model], col => {
          const text = col(2);
          if (typeof text === 'string' && text) out.set(`${col(0)}:${col(1)}`, text);
        }, revision);
    }
    return out;
  }

  /** Search supplies its model. A no-argument call still serves all-model diagnostics. */
  async getAllCached(libraryId?: number, modelId?: string, generation?: number): Promise<CachedEmbedding[]> {
    const libraryKey = libraryId === undefined ? undefined : libraryKeyFromLocalID(libraryId);
    if (libraryKey === null) return [];
    await this.ensureInit();
    // Read failures must be distinguishable from a successful empty index.
    return this.access(() => this.cache.get({ modelId, libraryKey }, generation));
  }

  /** Stream only the metadata and vectors required by the requested scope. */
  private async loadForCache({ modelId, libraryKey }: CacheScope): Promise<CachedEmbedding[]> {
    this.logger.debug('loadForCache(): reading the index...');
    const revision = this.generation.value;
    const decoder = new VectorDecoder();
    const rows: CachedEmbedding[] = [];
    let unreadable = 0;
    let paper: Pick<CachedEmbedding, 'itemPk' | 'libraryKey' | 'itemKey' | 'itemId' | 'title'> | undefined;

    const onRow = (row: any) => {
      const column = (index: number) => row.getResultByIndex(index);
      const itemPk = Number(column(0));
      // Passages of one paper arrive together: resolve it and keep its strings once.
      if (paper?.itemPk !== itemPk) {
        const identity = { libraryKey: column(1), itemKey: column(2) };
        paper = {
          itemPk,
          ...identity,
          itemId: localItemIDFromIdentity(identity) ?? -1,
          title: column(3) || '',
        };
      }
      const embedding = decoder.decode(column(7));
      if (embedding.length === 0) unreadable++;
      const textSource = (column(5) as TextSourceType) || 'abstract';
      const document = DOCUMENT_TEXT_SOURCES.has(textSource);
      const pageNumber = document ? column(8) : null;
      const paragraphIndex = document ? column(9) : null;
      rows.push({
        ...paper,
        chunkIndex: Number(column(4)),
        textSource,
        modelId: column(6) || '',
        embedding,
        pageNumber: pageNumber != null ? Number(pageNumber) : undefined,
        paragraphIndex: paragraphIndex != null ? Number(paragraphIndex) : undefined,
        noteKey: column(10) || undefined,
        attachmentKey: column(11) || undefined,
      });
    };

    // Follow the existing composite primary key. Include model_id in the cursor
    // because two models can share both the item and the passage number.
    const filters = ["i.library_key != 'orphan'"];
    const params: (number | string)[] = [];
    if (modelId !== undefined) { filters.push('c.model_id = ?'); params.push(modelId); }
    if (libraryKey !== undefined) { filters.push('i.library_key = ?'); params.push(libraryKey); }
    const key = 'c.item_pk, c.chunk_index, c.model_id';
    // For a library use its item index as the outer loop, then visit each
    // item's chunks in PK order. This avoids re-sorting the remaining library
    // on every page. Global loads can seek directly in the chunk index.
    const scoped = libraryKey !== undefined;
    const from = scoped
      ? `${DB_NAME}.items i CROSS JOIN ${DB_NAME}.chunks c ON c.item_pk = i.item_pk`
      : `${DB_NAME}.chunks c JOIN ${DB_NAME}.items i ON c.item_pk = i.item_pk`;
    const order = scoped ? 'i.item_pk, c.chunk_index, c.model_id' : key;
    for (let page = 1; ; page++) {
      checkGeneration(this.generation, revision);
      const start = rows.length;
      const last = rows[start - 1];
      const bindings = [...params];
      let cursor = '';
      if (last) {
        if (scoped) {
          cursor = ' AND i.item_pk >= ?';
          bindings.push(last.itemPk);
        }
        cursor += ` AND (${key}) > (?, ?, ?)`;
        bindings.push(last.itemPk, last.chunkIndex, last.modelId);
      }
      // onRow keeps columns together when the normal
      // multi-column result array may be empty.
      await Zotero.DB.queryAsync(
        `SELECT c.item_pk, i.library_key, i.item_key, i.title, c.chunk_index, c.text_source,
                c.model_id, c.embedding, c.page_number, c.paragraph_index, c.note_key, c.attachment_key
         FROM ${from}
         WHERE ${filters.join(' AND ')}${cursor}
         ORDER BY ${order} LIMIT ${CACHE_PAGE_ROWS}`,
        bindings,
        { onRow },
      );
      if (rows.length - start < CACHE_PAGE_ROWS) break;
      if (page % CACHE_PAGES_PER_GC === 0 && typeof Components !== 'undefined') {
        await new Promise<void>((resolve) => Components.utils.schedulePreciseGC(resolve));
      }
    }

    if (unreadable > 0) this.logger.warn(`loadForCache(): ${unreadable} unreadable embeddings`);
    this.logger.debug(`loadForCache(): ${rows.length} passages`);
    return rows;
  }

  /**
   * Invalidate the in-memory cache
   */
  invalidateCache(): void {
    // Also when nothing is loaded yet: a load may be under way, and it must not be kept.
    this.cache.invalidate();
    this.logger.debug('invalidateCache(): Cache invalidated');
  }

  /** All model partitions except the orphan bucket, for diagnostics. */
  async getAll(): Promise<PaperEmbedding[]> {
    return this.readEmbeddings("i.library_key != 'orphan'", []);
  }

  /**
   * Return current local Zotero itemIDs for all indexed items.
   * Items whose stable identity does not resolve to a local Zotero item
   * (orphans) are excluded.
   */
  async getUniqueItemIds(): Promise<number[]> {
    await this.ensureInit();
    const result: number[] = [];
    await this.readRows(
      `SELECT library_key, item_key FROM ${DB_NAME}.items WHERE library_key != 'orphan' ORDER BY item_pk`,
      [], col => {
        const id = localItemIDFromIdentity({ libraryKey: col(0), itemKey: col(1) });
        if (id !== null) result.push(id);
      });
    return result;
  }

  /**
   * Get embeddings for a specific library by local Zotero library ID.
   * Translates to library_key and delegates to getByLibraryKey.
   */
  async getByLibrary(libraryId: number): Promise<PaperEmbedding[]> {
    const libraryKey = libraryKeyFromLocalID(libraryId);
    if (!libraryKey) return [];
    return this.getByLibraryKey(libraryKey);
  }

  /** Full records for a specific library only. */
  async getByLibraryKey(libraryKey: string): Promise<PaperEmbedding[]> {
    if (libraryKey === 'orphan') return [];
    return this.readEmbeddings('i.library_key = ?', [libraryKey]);
  }

  /** @deprecated Use isIndexedByIdentity(libraryKey, itemKey). */
  async isIndexed(itemId: number): Promise<boolean> {
    await this.ensureInit();
    const item = Zotero.Items.get(itemId);
    if (!item) return false;
    const id = identityFromItem(item);
    if (!id) return false;
    return this.isIndexedByIdentity(id.libraryKey, id.itemKey);
  }

  /** @deprecated Use getChunkCountByIdentity(libraryKey, itemKey). */
  async getChunkCount(itemId: number): Promise<number> {
    const item = Zotero.Items.get(itemId);
    if (!item) return 0;
    const id = identityFromItem(item);
    if (!id) return 0;
    return this.getChunkCountByIdentity(id.libraryKey, id.itemKey);
  }

  /**
   * Get per-item indexing status for a list of items.
   *
   * Returns a Map keyed by item_id with indexedAt / wasTruncated /
   * pagesIndexed / pagesTotal / chunkCount. Items not in the index are
   * absent from the map. Designed for the item-tree column which can be
   * called with many ids at once.
   */
  async getIndexStatusMap(itemIds: number[]): Promise<Map<number, ItemIndexStatus>> {
    const result = new Map<number, ItemIndexStatus>();
    if (itemIds.length === 0) return result;

    const identities: Array<{ libraryKey: string; itemKey: string }> = [];
    const idByLookupKey = new Map<string, number>();
    for (const id of itemIds) {
      const item = Zotero.Items.get(id);
      if (!item) continue;
      const identity = identityFromItem(item);
      if (!identity) continue;
      identities.push(identity);
      idByLookupKey.set(`${identity.libraryKey}|${identity.itemKey}`, id);
    }

    const byIdentity = await this.getIndexStatusByIdentity(identities);

    for (const [lookupKey, status] of byIdentity.entries()) {
      const itemId = idByLookupKey.get(lookupKey);
      if (itemId !== undefined) {
        result.set(itemId, { ...status, itemId });
      }
    }

    return result;
  }

  /**
   * Identity-keyed variant of {@link getIndexStatusMap}.
   *
   * Returns a Map keyed by `${libraryKey}|${itemKey}` with per-item status.
   * Status fields and chunk count are scoped to the ACTIVE embedding model:
   * - Status (indexedAt / wasTruncated / pagesIndexed / pagesTotal) comes from
   *   `item_models` for the active model.
   * - chunkCount counts only active-model chunks.
   * - Items with no `item_models` row for the active model are absent from the map
   *   (not yet indexed with this model).
   *
   * Items not in the index at all are absent from the map.
   */
  async getIndexStatusByIdentity(
    identities: Array<{ libraryKey: string; itemKey: string }>
  ): Promise<Map<string, ItemIndexStatus>> {
    const result = new Map<string, ItemIndexStatus>();
    await this.readCoverage(identities, getActiveModelId(), result);
    return result;
  }

  /** Read the requested model's summary and notes, even if a different model
   * updated the shared items row last. Never load body text or vectors here. */
  async getIndexedInputs(
    identities: Array<{ libraryKey: string; itemKey: string }>, modelId = getActiveModelId(),
  ): Promise<Map<string, IndexedInput>> {
    await this.ensureInit();
    const rows = new Map<string, IndexedInput>();
    if (!identities.length) return rows;
    await this.readRows(
      `SELECT i.library_key, i.item_key, i.title, i.abstract, im.was_truncated,
              c.text_source, c.chunk_text, c.note_key, im.content_hash,
              (SELECT MAX(COALESCE(CASE WHEN body.page_number > 0 THEN body.attachment_key END, ''))
               FROM ${DB_NAME}.chunks body WHERE body.item_pk = i.item_pk
                 AND body.model_id = ? AND body.text_source IN (${DOCUMENT_PARAMS})),
              i.model_id, i.was_truncated, i.content_hash
       FROM (VALUES ${identities.map(() => '(?, ?)').join(',')}) AS wanted
       JOIN ${DB_NAME}.items i ON i.library_key = wanted.column1 AND i.item_key = wanted.column2
       LEFT JOIN ${DB_NAME}.item_models im ON im.item_pk = i.item_pk AND im.model_id = ?
       LEFT JOIN ${DB_NAME}.chunks c ON c.item_pk = i.item_pk AND c.model_id = ?
         AND c.text_source IN ('summary','note')
       WHERE im.item_pk IS NOT NULL OR EXISTS (
         SELECT 1 FROM ${DB_NAME}.chunks existing WHERE existing.item_pk = i.item_pk AND existing.model_id = ?
       )
       ORDER BY i.item_pk, c.chunk_index`,
      [modelId, ...DOCUMENT_SOURCES, ...identities.flatMap(id => [id.libraryKey, id.itemKey]),
        modelId, modelId, modelId], col => {
        const key = `${col(0)}|${col(1)}`;
        let row = rows.get(key);
        if (!row) {
          // Missing coverage means a partial write. An empty digest means
          // a snapshot refresh was deferred. Neither is a completed read.
          // A first partial write records truncation only on the shared row.
          // Never use another model's metadata or infer coverage from it.
          const ownPartial = col(8) == null && col(10) === modelId;
          row = {
            title: col(2), abstract: col(3), summary: [], notes: [],
            wasTruncated: !!(ownPartial ? col(11) : col(4)),
            contentHash: ownPartial ? col(12) : col(8) ?? undefined,
            // A paper has one page source per model, but legacy rows may
            // lack its key. MAX yields NULL without a body, '' without a
            // location and the verified key even if the first row lacks it.
            needsRetry: !col(8), hasDocument: col(9) != null, pdfKey: col(9) || undefined,
          };
          rows.set(key, row);
        }
        if (col(5) === 'summary') row.summary.push(col(6) ?? '');
        if (col(5) === 'note') row.notes.push({ text: col(6) ?? '', noteKey: col(7) ?? undefined });
      });
    return rows;
  }

  /** Keyword scope is independent of the selected model. Stop at the first
   * covered item per requested library, ignoring unindexed item shells. */
  async getIndexedLibraryKeys(keys: string[]): Promise<Set<string>> {
    const covered = new Set<string>();
    if (!keys.length) return covered;
    // Unscoped keyword searches consult group coverage even without vectors.
    const revision = this.generation.value;
    await this.ensureInit();
    for (let i = 0; i < keys.length; i += 200) {
      checkGeneration(this.generation, revision);
      const batch = keys.slice(i, i + 200);
      const rows = await this.access<string[]>(() => Zotero.DB.columnQueryAsync(
        `WITH wanted(key) AS (VALUES ${batch.map(() => '(?)').join(',')})
         SELECT key FROM wanted WHERE EXISTS (
           SELECT 1 FROM ${DB_NAME}.items i
           JOIN ${DB_NAME}.item_models im ON im.item_pk = i.item_pk
           WHERE i.library_key = wanted.key
         )`, batch), revision);
      for (const key of rows) covered.add(key);
    }
    checkGeneration(this.generation, revision);
    return covered;
  }

  /** Coverage lookup for callers that only need the active model's keys. */
  async getIndexedKeys(identities: Array<{ libraryKey: string; itemKey: string }>): Promise<Set<string>> {
    return this.readCoverage(identities, getActiveModelId());
  }

  private async readCoverage(
    identities: Array<{ libraryKey: string; itemKey: string }>,
    modelId: string,
    status?: Map<string, ItemIndexStatus>,
  ): Promise<Set<string>> {
    await this.ensureInit();
    const covered = new Set<string>();
    const details = status ? `, im.indexed_at, im.was_truncated, im.pages_indexed, im.pages_total,
      (SELECT COUNT(*) FROM ${DB_NAME}.chunks c WHERE c.item_pk = im.item_pk AND c.model_id = im.model_id)` : '';
    for (let start = 0; start < identities.length; start += 400) {
      const batch = identities.slice(start, start + 400);
      await this.readRows(
        `SELECT i.library_key, i.item_key${details}
         FROM (VALUES ${batch.map(() => '(?, ?)').join(',')}) AS wanted
         JOIN ${DB_NAME}.items i ON i.library_key = wanted.column1 AND i.item_key = wanted.column2
         JOIN ${DB_NAME}.item_models im ON im.item_pk = i.item_pk AND im.model_id = ?`,
        [...batch.flatMap(id => [id.libraryKey, id.itemKey]), modelId], col => {
          const libraryKey = col(0);
          const itemKey = col(1);
          const key = `${libraryKey}|${itemKey}`;
          covered.add(key);
          status?.set(key, {
            libraryKey, itemKey, indexedAt: col(2), wasTruncated: Number(col(3)) === 1,
            pagesIndexed: Number(col(4)), pagesTotal: Number(col(5)), chunkCount: Number(col(6)),
          });
        });
    }
    return covered;
  }

  /** @deprecated Use needsReindexByIdentity. */
  async needsReindex(itemId: number, contentHash: string): Promise<boolean> {
    const { identityFromItem } = await import('./identity-resolver');
    const item = Zotero.Items.get(itemId);
    if (!item) return true;
    const id = identityFromItem(item);
    if (!id) return true;
    return this.needsReindexByIdentity(id.libraryKey, id.itemKey, contentHash);
  }

  /** Only the migration bucket is purgeable. Unsynced live libraries stay intact. */
  async countOrphans(): Promise<number> {
    await this.ensureInit();
    return Number(await this.readValue(
      `SELECT COUNT(*) FROM ${DB_NAME}.items WHERE library_key = 'orphan'`)) || 0;
  }

  /** Delete coverage explicitly as Zotero may disable foreign key cascades. */
  async purgeOrphans(): Promise<number> {
    await this.ensureInit();
    const orphans = `SELECT item_pk FROM ${DB_NAME}.items WHERE library_key = 'orphan'`;
    let count = 0;
    await this.invalidatingTransaction(async () => {
      count = Number(await Zotero.DB.valueQueryAsync(
        `SELECT COUNT(*) FROM ${DB_NAME}.items WHERE library_key = 'orphan'`)) || 0;
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.chunks WHERE item_pk IN (${orphans})`);
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.item_models WHERE item_pk IN (${orphans})`);
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.orphan_items WHERE library_key = 'orphan'`);
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.items WHERE library_key = 'orphan'`);
    });
    return count;
  }

  /**
   * Clear every model and library, including last-run metadata. Keep the
   * schema version, migration records and unrelated metadata.
   */
  async clear(): Promise<void> {
    await this.ensureInit();

    await this.invalidatingTransaction(async () => {
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.chunks`);
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.item_models`);
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.items`);
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.orphan_items`);
      await Zotero.DB.queryAsync(
        `DELETE FROM ${DB_NAME}.metadata WHERE key IN ('indexingMode', 'lastIndexDurationMs')`
      );
      // Reset autoincrement counter so item_pks start from 1 again.
      // sqlite_sequence is the SQLite system table; failure here is non-fatal
      // (e.g. if AUTOINCREMENT was never used), so isolate the error.
      try {
        await Zotero.DB.queryAsync(
          `DELETE FROM ${DB_NAME}.sqlite_sequence WHERE name IN ('items')`
        );
      } catch (e) {
        this.logger.warn(`clear(): could not reset sqlite_sequence: ${e}`);
      }
    });
    this.logger.info('Cleared all embeddings and last-run metadata');
  }

  /**
   * Get count of stored embedding chunks (excludes chunks belonging to
   * orphaned items so the figure matches what search will actually see).
   */
  async getCount(): Promise<number> {
    if (!this.initialized) return 0;

    try {
      const v = await this.readValue(`
        SELECT COUNT(*) FROM ${DB_NAME}.chunks c
        INNER JOIN ${DB_NAME}.items i ON c.item_pk = i.item_pk
        WHERE i.library_key != 'orphan'
      `);
      return Number(v) || 0;
    } catch (e) {
      return 0;
    }
  }

  /**
   * Get count of unique items (papers), excluding orphans.
   */
  async getItemCount(): Promise<number> {
    if (!this.initialized) return 0;

    try {
      const v = await this.readValue(`
        SELECT COUNT(*) FROM ${DB_NAME}.items WHERE library_key != 'orphan'
      `);
      return Number(v) || 0;
    } catch (e) {
      return 0;
    }
  }

  /** Read coverage and total at the same revision, excluding orphan items. */
  async getCoverage(modelId: string): Promise<{ covered: number; total: number }> {
    await this.ensureInit();
    const counts = { covered: 0, total: 0 };
    await this.readRows(
      `SELECT COUNT(im.item_pk), COUNT(*) FROM ${DB_NAME}.items i
       LEFT JOIN ${DB_NAME}.item_models im ON im.item_pk = i.item_pk AND im.model_id = ?
       WHERE i.library_key != 'orphan'`, [modelId], col => {
        counts.covered = Number(col(0));
        counts.total = Number(col(1));
      });
    return counts;
  }

  /** Per-model counts and approximate storage, including partially indexed items. */
  async getPerModelStats(): Promise<Array<{ modelId: string; items: number; chunks: number; storageBytes: number }>> {
    await this.ensureInit();
    const out: Array<{ modelId: string; items: number; chunks: number; storageBytes: number }> = [];
    // Compute lengths before grouping so the sorter only holds keys and sizes.
    // The subquery LIMIT prevents SQLite from flattening it into the aggregate.
    await this.readRows(
      `SELECT model_id, COUNT(DISTINCT item_pk), COUNT(*), SUM(bytes)
       FROM (SELECT model_id, item_pk, LENGTH(CAST(embedding AS BLOB)) AS bytes
             FROM ${DB_NAME}.chunks LIMIT -1)
       GROUP BY model_id ORDER BY model_id`, [], col => {
        out.push({ modelId: col(0), items: Number(col(1)), chunks: Number(col(2)), storageBytes: Number(col(3)) });
      });
    return out;
  }

  /**
   * Delete all chunks and item_models rows for a given model, leaving the
   * items identity rows intact. Returns the count of chunks deleted.
   */
  async deleteModelEmbeddings(modelId: string): Promise<number> {
    await this.ensureInit();
    let deleted = 0;
    await this.invalidatingTransaction(async () => {
      deleted = Number(await Zotero.DB.valueQueryAsync(
        `SELECT COUNT(*) FROM ${DB_NAME}.chunks WHERE model_id = ?`, [modelId]));
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.chunks WHERE model_id = ?`, [modelId]);
      await Zotero.DB.queryAsync(`DELETE FROM ${DB_NAME}.item_models WHERE model_id = ?`, [modelId]);
    });
    return deleted;
  }

  /** Read counts and active-model coverage from one SQLite snapshot. Each
   * identity contributes at most one paper, regardless of models or passages.
   * Incomplete passages remain in the physical counts but only a committed
   * item_models row counts towards coverage, as in getCoverage(). */
  async getStats(): Promise<VectorStoreStats> {
    await this.ensureInit();
    const modelId = getActiveModelId();
    let totalPapers = 0, indexedPapers = 0, totalChunks = 0, chunksWithLocation = 0, covered = 0;
    let lastIndexed: Date | null = null;
    await this.readRows(
      `SELECT COUNT(*), COUNT(NULLIF(passages, 0)), COALESCE(SUM(passages), 0),
              COALESCE(SUM(located), 0), COUNT(active_pk),
              MAX(CASE WHEN passages > 0 THEN indexed_at END)
         FROM (
           SELECT i.indexed_at, im.item_pk AS active_pk,
                  COUNT(c.item_pk) AS passages, COUNT(c.page_number) AS located
             FROM ${DB_NAME}.items i
             LEFT JOIN ${DB_NAME}.item_models im ON im.item_pk = i.item_pk AND im.model_id = ?
             LEFT JOIN ${DB_NAME}.chunks c ON c.item_pk = i.item_pk
            WHERE i.library_key != 'orphan'
            GROUP BY i.item_pk
         )`,
      [modelId], col => {
        totalPapers = Number(col(0));
        indexedPapers = Number(col(1));
        totalChunks = Number(col(2));
        chunksWithLocation = Number(col(3));
        covered = Number(col(4));
        if (col(5)) lastIndexed = new Date(String(col(5)));
      },
    );

    // Get actual storage size from file
    let storageUsedBytes = 0;
    try {
      const dbPath = this.getDbPath();
      const fileInfo = await IOUtils.stat(dbPath);
      storageUsedBytes = fileInfo.size;
    } catch (e) {
      // Fallback to estimation if file stat fails
      this.logger.warn(`getStats(): Could not stat database file: ${e}`);
      storageUsedBytes = totalChunks * (768 * 4 + 200);
    }
    return {
      totalPapers, indexedPapers, totalChunks,
      avgChunksPerPaper: indexedPapers ? Math.round(totalChunks * 10 / indexedPapers) / 10 : 0,
      modelId, activeModel: modelId,
      coverage: { covered, total: totalPapers },
      lastIndexed, storageUsedBytes, chunksWithLocation,
      locationCoveragePercent: totalChunks ? Math.round(chunksWithLocation * 100 / totalChunks) : 0,
    };
  }

  /**
   * Get metadata value
   */
  async getMetadata(key: string): Promise<any> {
    await this.ensureInit();

    // Read the single scalar directly. On Zotero 11, rows[0].value can be
    // undefined even when the metadata row contains a non-empty string.
    const value = await this.readValue(`
      SELECT value FROM ${DB_NAME}.metadata WHERE key = ?
    `, [key]);
    if (value === false || value == null) return undefined;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }

  /**
   * Set metadata value
   */
  async setMetadata(key: string, value: any): Promise<void> {
    await this.ensureInit();

    const stringValue = typeof value === 'string' ? value : JSON.stringify(value);

    await this.keepAttached(() => this.access(() => Zotero.DB.queryAsync(`
      INSERT OR REPLACE INTO ${DB_NAME}.metadata (key, value) VALUES (?, ?)
    `, [key, stringValue])));
  }

  /**
   * Ensure store is initialized
   */
  protected async ensureInit(): Promise<void> {
    this.requireRunning();
    if (!this.initialized) await this.init();
    this.requireRunning();
  }

  /** A transaction flag can outlive a detached connection. Probe it even
   * then. Recovery only attaches and validates an existing Core file: it
   * neither starts a nested transaction nor waits for the caller to commit. */
  private access<T>(work: () => Promise<T>, revision?: number): Promise<T> {
    return useAttachment(this.generation, async () => {
      this.requireRunning();
      await this.checkAttachment();
      this.requireRunning();
      if (revision !== undefined) checkGeneration(this.generation, revision);
      return work();
    });
  }

  private readValue(sql: string, params?: (string | number)[]): Promise<any> {
    return this.access(() => Zotero.DB.valueQueryAsync(sql, params));
  }

  /**
   * Check if store is ready
   */
  isReady(): boolean {
    return this.initialized && !this.shutdownPromise;
  }

  /** Stop admission synchronously. An old instance stays stopped even if a
   * later plugin instance opens the same database on Zotero's connection. */
  shutdown(): Promise<void> {
    return this.shutdownPromise ??= Promise.allSettled(this.pending).then(() => this.finishClose());
  }

  /** A regular close still permits the next access to initialize the store. */
  close(): Promise<void> {
    return this.shutdownPromise ?? this.finishClose();
  }

  private async finishClose(): Promise<void> {
    this.initialized = false;
    this.invalidateCache();
    await changeAttachment(this.generation, () => this.detachDatabase());
    this.logger.debug('SQLite store closed');
  }

  /**
   * Compact the database to reclaim unused space.
   * Uses VACUUM INTO to create a compacted copy, then replaces the original.
   * This is necessary because SQLite VACUUM doesn't work on ATTACHed databases.
   */
  async compactDatabase(): Promise<{ beforeBytes: number; afterBytes: number }> {
    await this.ensureInit();
    return this.keepAttached(() => changeAttachment(this.generation, async () => {
      await this.checkAttachment();
      return this.compact();
    }));
  }

  private async compact(): Promise<{ beforeBytes: number; afterBytes: number }> {
    const dbPath = this.getDbPath();
    const tempPath = dbPath + '.' + Zotero.Utilities.randomString(16) + '.compact';

    // Get size before
    const beforeInfo = await IOUtils.stat(dbPath);
    this.requireRunning();
    const beforeBytes = beforeInfo.size;

    this.logger.info(`Compacting database (current size: ${beforeBytes} bytes)...`);

    try {
      // VACUUM INTO creates a fresh, compacted copy
      // Note: VACUUM INTO does not support parameter binding in SQLite's grammar
      const safePath = tempPath.replace(/'/g, "''");
      await Zotero.DB.queryAsync(`VACUUM ${DB_NAME} INTO '${safePath}'`);
      this.requireRunning();

      // Detach current database
      await Zotero.DB.queryAsync(`DETACH DATABASE ${DB_NAME}`);
      this.attached = false;
      this.logger.debug('Index detached for file replacement');

      // Replace original with compacted copy
      this.requireRunning();
      await IOUtils.move(tempPath, dbPath);

      // Revalidate ownership and structure before accepting new requests.
      await this.openIndex(true);

      // Get size after
      const afterInfo = await IOUtils.stat(dbPath);
      const afterBytes = afterInfo.size;

      this.logger.info(
        `Database compacted: ${beforeBytes} -> ${afterBytes} bytes ` +
        `(saved ${beforeBytes - afterBytes} bytes, ${Math.round((1 - afterBytes / beforeBytes) * 100)}%)`
      );

      this.invalidateCache();
      return { beforeBytes, afterBytes };
    } catch (error: any) {
      // Clean up temp file if it exists
      try { await IOUtils.remove(tempPath); } catch (e) { /* ignore */ }
      // A failed move still leaves the original in place. Recover before
      // yielding the writer, including when a deferred deletion is waiting.
      if (!this.attached && !this.shutdownPromise) {
        try { await this.openIndex(true); }
        catch (recovery) {
          this.initialized = false;
          this.invalidateCache();
          this.logger.error(`Cannot reopen the Core index: ${recovery}`);
        }
      }
      this.logger.error(`Compaction failed: ${error?.message || error}`);
      throw error;
    }
  }

  /**
   * Get the database file path (for external use)
   */
  getDatabasePath(): string {
    return this.getDbPath();
  }

  /**
   * Bytes that would be reclaimed by VACUUM. Reads the SQLite freelist
   * (pages marked free by DROP/DELETE that the file still holds onto until
   * VACUUM rewrites the database).
   */
  async getReclaimableBytes(): Promise<number> {
    await this.ensureInit();
    try {
      const pageSize = await this.readValue(`PRAGMA ${DB_NAME}.page_size`);
      const freelistCount = await this.readValue(`PRAGMA ${DB_NAME}.freelist_count`);
      return Number(pageSize) * Number(freelistCount);
    } catch (e: any) {
      this.logger.warn(`getReclaimableBytes failed: ${e?.message || e}`);
      return 0;
    }
  }
}

// Export singleton
export const vectorStoreSQLite = new VectorStoreSQLite();
