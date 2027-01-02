-- ZotSeek-Core 2.1.0-alpha-8.2 | Fresh index DDL | v33
-- Run only in an empty scratch database attached as zotseek.
-- Run from the repository root with the sqlite3 CLI. Both databases stay in memory.
--   sqlite3 :memory: "ATTACH ':memory:' AS zotseek" ".read docs/schema/v33.sql" ".schema"
-- Core validates the attachment and controls the transaction. After the last index,
-- stampCore() sets schema_version = '33' and schema_owner = 'zotseek-core'.
-- This file creates structure only. It never opens a file or claims ownership.
-- Each @table or @index block contains one statement. Comments precede the DDL.

-- @table metadata One index setting, version or ownership marker per key.
-- @column key Core uses text names. SQL permits NULL here because this is a rowid table with a non-integer primary key. Core assigns no meaning to a NULL key.
-- @column value Plain text or serialized JSON. Core parses JSON when possible and reads SQL NULL as absent. An initialized index requires both schema_version and schema_owner.
-- @note The bulk writer also records indexingMode (abstract or full) and lastIndexDurationMs (milliseconds as decimal text). Clearing the index removes these two values and retains the version and ownership markers.
CREATE TABLE IF NOT EXISTS zotseek.metadata (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- @table items One shared identity and metadata snapshot per library and item key, across all models.
-- @column item_pk Internal integer row identifier. SQLite allocates it on insertion. Zotero resolves its own local IDs separately.
-- @column library_key Stable library scope. Core uses user for a personal library and group:<groupID> for a server group ID. The reserved orphan value marks the purgeable bucket.
-- @column item_key Stable Zotero item key, normally eight characters. Its scope is the library.
-- @column title Display title captured on write. The extraction path can use Untitled as a fallback.
-- @column abstract Abstract text. NULL means no abstract was stored.
-- @column model_id Model identifier from the last update of this shared snapshot. It may differ from the current search model.
-- @column indexed_at Time assigned to that write, normally an ISO 8601 UTC timestamp.
-- @column content_hash Change token for the shared snapshot. Current writes use a signed 32-bit value in hexadecimal. An empty string can request a retry.
-- @column was_truncated Integer flag. 1 records truncation, including a note or chunk limit. 0 alone does not establish completeness.
-- @column pages_indexed Count of distinct page numbers represented after chunking. May include estimates. Zero when no pages were counted.
-- @column pages_total Source page count when available. Zero can mean unknown or inapplicable.
-- @note The pair (library_key, item_key) is unique. Use item_models for model-specific decisions. A shared item can remain after its passages have been removed.
CREATE TABLE IF NOT EXISTS zotseek.items (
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
);

-- @table chunks One stored passage and vector per item, chunk position and model.
-- @column item_pk Internal parent identifier, shared across models.
-- @column chunk_index Zero-based passage position within this item and model. Gaps can occur.
-- @column model_id Embedding model identifier. Interpret each vector in its own model space.
-- @column chunk_text Passage before model-specific prefixes. It can include the title. NULL means no text was stored, including an empty input on the normal write path.
-- @column text_source The chunker emits summary, content, methods, findings or note. Core also recognizes abstract, title_only and legacy fulltext. Annotation hits are never stored. SQL imposes no list of values.
-- @column embedding Base64 of native Float32Array bytes, four bytes per component. A 768-component vector has 3,072 raw bytes and 4,096 Base64 characters. The reader also supports legacy JSON.
-- @column page_number One-based page when known. A page without a verified PDF key may be estimated. NULL means no page. Ignore page values on summaries and notes.
-- @column paragraph_index Zero-based paragraph position, page-local for page extraction or cumulative in the fallback text. NULL means unavailable.
-- @column start_char Approximate inclusive start in fallback text, in UTF-16 code units. Split passages can share offsets. NULL when unavailable, including page-by-page extraction.
-- @column end_char Approximate exclusive end in fallback text, in UTF-16 code units. NULL when unavailable.
-- @column bbox Optional JSON array [left, top, right, bottom]. Units are unspecified. NULL means no box, as in ordinary batch writes.
-- @column note_key Child note key in the parent library, normally eight characters. NULL for unrelated passages or an unknown note. A recorded key may become stale.
-- @column attachment_key Child PDF key in the parent library, normally eight characters. NULL when no PDF source is established, including cached text without a verified source.
-- @note Core resolves child keys and checks ownership in Zotero. Neither key is a foreign key into Zotero. Preserve an excerpt even if its source cannot be opened.
CREATE TABLE IF NOT EXISTS zotseek.chunks (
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
);

-- @table item_models One stored coverage marker per item and model.
-- @column item_pk Internal parent identifier.
-- @column model_id Model to which this coverage marker applies.
-- @column indexed_at ISO 8601 UTC time supplied for this model's recorded write. An unsuccessful refresh can leave the previous time in place.
-- @column content_hash Change token stored per model. The hexadecimal hash covers passage text, PDF keys with their pages, and note truncation. It omits page numbers for passages without a PDF key, note keys and the model ID. An empty value can request a retry.
-- @column was_truncated Integer flag for this model. 1 records truncation. 0 is not a guarantee of success.
-- @column pages_indexed Distinct pages represented after chunking for this model. Zero if none were counted. This is not a recount of stored passages.
-- @column pages_total Source page count for this model. Zero can mean unknown or inapplicable.
-- @note A partial first pass can leave searchable chunks without a marker. A failed refresh can preserve an older marker. Matching on (item_pk, model_id) is an application convention.
CREATE TABLE IF NOT EXISTS zotseek.item_models (
  item_pk INTEGER NOT NULL,
  model_id TEXT NOT NULL,
  indexed_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  was_truncated INTEGER NOT NULL DEFAULT 0,
  pages_indexed INTEGER NOT NULL DEFAULT 0,
  pages_total INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_pk, model_id),
  FOREIGN KEY (item_pk) REFERENCES items(item_pk) ON DELETE CASCADE
);

-- @table orphan_items At most one diagnostic record per item_pk for unresolved legacy identities.
-- @column item_pk Integer row identifier used to correlate with items by convention. SQL does not require the parent to exist.
-- @column library_key Recorded scope. The orphan bucket is distinct from a temporarily unavailable group.
-- @column item_key Recorded item key, interpreted within that scope.
-- @column detected_at Detection time as text. No specific timestamp format is enforced.
-- @column reason Diagnostic text. No fixed list of values is enforced.
-- @note Core counts purgeable items by items.library_key = 'orphan'. The purge separately removes diagnostics with orphan_items.library_key = 'orphan'.
CREATE TABLE IF NOT EXISTS zotseek.orphan_items (
  item_pk INTEGER PRIMARY KEY,
  library_key TEXT NOT NULL,
  item_key TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  reason TEXT NOT NULL
);

-- @index idx_items_identity Lookup by stable identity. This repeats the column order of the unique constraint.
CREATE INDEX IF NOT EXISTS zotseek.idx_items_identity
  ON items(library_key, item_key);

-- @index idx_items_library_key Lookup by library scope.
CREATE INDEX IF NOT EXISTS zotseek.idx_items_library_key
  ON items(library_key);

-- @index idx_items_content_hash Lookup by the shared change token.
CREATE INDEX IF NOT EXISTS zotseek.idx_items_content_hash
  ON items(content_hash);

-- @index idx_chunks_item_pk Lookup of passages across models for one item.
CREATE INDEX IF NOT EXISTS zotseek.idx_chunks_item_pk
  ON chunks(item_pk);

-- @index idx_chunks_page_number Lookup by stored page number.
CREATE INDEX IF NOT EXISTS zotseek.idx_chunks_page_number
  ON chunks(page_number);

-- @index idx_orphan_items_identity Lookup of diagnostics by recorded identity. This index permits duplicates.
CREATE INDEX IF NOT EXISTS zotseek.idx_orphan_items_identity
  ON orphan_items(library_key, item_key);
