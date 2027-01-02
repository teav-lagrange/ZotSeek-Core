-- ZotSeek-Core | SQLite schema v34 | Fresh index only | Revision 4 | 2027-01-02
-- Core 2.1.0-alpha-10 target. #226 creates v34 in isolation. #229 activates it.
-- Run from the directory containing this file. Both databases stay in memory.
--   sqlite3 -bail :memory: "PRAGMA foreign_keys=ON" "PRAGMA foreign_keys" "ATTACH ':memory:' AS zotseek" "BEGIN" ".read v34.sql" "COMMIT" ".schema"
--
-- Connection requirements
--   1. Use a dedicated connection. The initializer removes the `zotseek.`
--      prefix to target main. Enable foreign keys before BEGIN.
--   2. Read PRAGMA foreign_keys on the actual connection. Require the value 1
--      on every open or reconnect. Do not write if the value is 0 or missing.
--      Changing foreign_keys inside a transaction has no effect.
--   3. Check that the target database is empty. Begin a transaction, create
--      the schema, and roll back on any error. Name collisions are errors.
--   4. Run PRAGMA foreign_key_check on the target database. Expect no rows.
--      This checks stored references only. Confirm enforcement separately.
-- Do not apply this file to a v33 or a Zotero database.
-- This reference only defines structure. The isolated initializer writes
-- schema_version = '34' and schema_owner = 'zotseek-core' before committing.
-- Create a separate empty index. Leave v33 and v10 files and their sidecars
-- intact. Do not migrate data or run the automatic v10 import for v34.
-- Each @table or @index block describes one statement. Comments precede DDL.

-- @table metadata One index-wide setting, version or ownership marker per key.
-- @column key Name of the setting. The initializer records schema_version and schema_owner. A bulk run may set lastIndexDurationMs.
-- @column value Required text or serialized JSON. Omit the row for an absent setting. Store the last duration in milliseconds as decimal text.
-- @note Read the active mode and child-note option from Zotero preferences. Each stored configuration records its own mode and note setting.
CREATE TABLE zotseek.metadata (
    key   TEXT NOT NULL PRIMARY KEY,
    value TEXT NOT NULL
);

-- @table models One local identity per embedding model used in this index.
-- @column model_pk Local integer key allocated by SQLite. Only meaningful in this index.
-- @column model_id Stable identifier supplied by the Core model registry. The application must distinguish incompatible server model revisions.
-- @column dimensions Positive number of components expected in each vector. Equal dimensions alone do not imply compatible vector spaces.
-- @note The registry and preferences select and configure the active model. The writer must validate each vector against the selected model.
CREATE TABLE zotseek.models (
    model_pk   INTEGER NOT NULL PRIMARY KEY,
    model_id   TEXT NOT NULL UNIQUE CHECK (length(trim(model_id)) > 0),
    dimensions INTEGER NOT NULL CHECK (typeof(dimensions) = 'integer' AND dimensions > 0)
);

-- Example write for the application, separate from schema creation.
--   INSERT INTO zotseek.items (library_key, item_key, title, abstract)
--   VALUES (?, ?, ?, ?)
--   ON CONFLICT (library_key, item_key) DO UPDATE
--   SET title = excluded.title, abstract = excluded.abstract;
--
-- @table items One bibliographic snapshot shared by all models for a stable Zotero identity.
-- @column item_pk Internal integer key allocated by SQLite. Resolve the current Zotero item from the stable pair before acting on it.
-- @column library_key Stable library scope, normally user or group:<groupID>. Use the server group ID for a group library.
-- @column item_key Zotero parent key, unique within library_key. Local numeric Zotero IDs can change.
-- @column title Display title captured on write. The title and abstract together form the summary source.
-- @column abstract Abstract captured on write. NULL means no abstract was stored.
-- @note Update a bibliographic snapshot in place. Use UPSERT on (library_key, item_key) and preserve item_pk. INSERT OR REPLACE can delete the parent and cascade to every model.
-- @note Temporary lookup failures do not establish that an item was deleted. Deleting a confirmed parent cascades to its configurations and passages for all models.
CREATE TABLE zotseek.items (
    item_pk     INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    library_key TEXT NOT NULL CHECK (length(trim(library_key)) > 0),
    item_key    TEXT NOT NULL CHECK (length(trim(item_key)) > 0),
    title       TEXT NOT NULL,
    abstract    TEXT,
    UNIQUE (library_key, item_key)
);

-- @table item_models Current state and last successful coverage for one item, model, mode and child-note setting.
-- @column item_pk Parent bibliographic item. References items.item_pk.
-- @column model_pk Model used for the requested coverage. References models.model_pk.
-- @column indexing_mode Requested scope. abstract covers the summary. full adds every attached HTML snapshot and all PDFs, including supplements. intermediate is reserved for the summary and snapshots.
-- @column include_child_notes 1 adds every child note to the requested sources in any mode. 0 excludes notes. The alpha-10 target includes four configurations. EPUB is outside all modes.
-- @column indexed_at ISO 8601 UTC timestamp of the last successful coverage for this exact configuration. NULL exactly when content_hash is NULL. A verified empty read (N5) is a success.
-- @column content_hash Fingerprint of the last successful read for this exact configuration. NULL exactly when indexed_at is NULL. Keep it on failure or invalidation.
-- @column was_truncated 1 records a configured passage limit. A limit alone is not a failure. The writer preserves the relevant result across an unsuccessful refresh.
-- @column needs_update 1 marks pending work, including a change notification or the removal of passages this configuration required. It does not start indexing.
-- @column needs_retry 1 records an unresolved incident for this configuration, including a failed first attempt. It can coexist with needs_update.
-- @note Record every attempt, including a total failure. A row alone never proves success. Keep indexed_at on failure. Clear pending flags on success unless a concurrent change still requires work.
-- @note A retry rechecks all requested sources. Per-source diagnostics are transient. Prefer exclusion, then needs_retry, then needs_update, then the established result when displaying status.
-- @note With needs_retry set, a previous success means N7. Without a previous success, usable passages distinguish N2 from N1. A lack of passages alone never proves N5.
-- @note Before the first success, both indexed_at and content_hash are NULL. SQLite requires both or neither. A matching fingerprint alone proves neither current coverage nor passage integrity.
-- @note Include source types, stable child keys, ordered passages within each source and verified locations. Ignore attachment enumeration order. Preserve duplicates.
-- @note Verify equivalent requests before recording a new success. Do not copy another configuration's timestamp or infer a verified empty read from its fingerprint.
CREATE TABLE zotseek.item_models (
    item_pk             INTEGER NOT NULL,
    model_pk            INTEGER NOT NULL,
    indexing_mode       TEXT NOT NULL CHECK (indexing_mode IN ('abstract', 'intermediate', 'full')),
    include_child_notes INTEGER NOT NULL CHECK (include_child_notes IN (0, 1)),
    indexed_at          TEXT CHECK (indexed_at IS NULL OR length(trim(indexed_at)) > 0),
    content_hash        TEXT CHECK (content_hash IS NULL OR length(trim(content_hash)) > 0),
    was_truncated       INTEGER NOT NULL DEFAULT 0 CHECK (was_truncated IN (0, 1)),
    needs_update        INTEGER NOT NULL DEFAULT 0 CHECK (needs_update IN (0, 1)),
    needs_retry         INTEGER NOT NULL DEFAULT 0 CHECK (needs_retry IN (0, 1)),
    PRIMARY KEY (item_pk, model_pk, indexing_mode, include_child_notes),
    CONSTRAINT ck_item_models_success CHECK ((indexed_at IS NULL) = (content_hash IS NULL)),
    FOREIGN KEY (item_pk)  REFERENCES items(item_pk)   ON DELETE CASCADE,
    FOREIGN KEY (model_pk) REFERENCES models(model_pk) ON DELETE RESTRICT
);

-- @table chunks One passage and its embedding for an item and model, shared by that model's configurations.
-- @column item_pk Parent bibliographic item. References items.item_pk.
-- @column chunk_index Zero-based position within the complete passage set for this item and model. Gaps are allowed. Positions are shared across source types.
-- @column model_pk Embedding space for this vector. References models.model_pk.
-- @column source_type Origin of the passage. summary is the title and abstract together, html is an attached snapshot, pdf is an attached PDF, and note is a child note.
-- @column chunk_text Passage before any model-specific prefix. NULL means no passage text was retained.
-- @column text_source Required content classification such as summary, content, methods, findings or note. The classifier vocabulary can evolve independently of source_type.
-- @column embedding Base64 text encoding of Float32Array bytes. Reject empty and all-space values. The writer validates the encoding, decoded length and model compatibility.
-- @column page_number One-based physical PDF page if verified. NULL for unknown locations, estimated pages and non-PDF sources.
-- @column paragraph_index Zero-based integer position in the extraction context. NULL when unavailable.
-- @column start_char Inclusive, zero-based UTF-16 offset in the source text. The position may be approximate. NULL when unavailable.
-- @column end_char Exclusive, zero-based UTF-16 offset in the source text. NULL when unavailable. If both bounds are known, end_char must be at least start_char.
-- @column bbox Optional JSON array [left, top, right, bottom] for a passage location. NULL when unavailable.
-- @column note_key Zotero child note key. Required only for note passages. Resolve it in the parent library and verify ownership.
-- @column attachment_key Zotero attachment key. Required for every html or pdf passage, including cached text. Extract and split each attachment separately.
-- @note Source keys refer to Zotero through its API. Preserve verified passages on uncertain reads. No foreign key to a configuration is appropriate because one passage can serve several configurations.
-- @note After a confirmed reduction, remove only excluded passage types for that item and model, including disabled notes. In the same transaction, flag only configurations that lost required passages. Preserve prior successes and incidents.
-- @note Filter the four columns of a configuration key before joining it to chunks, or aggregate separately to avoid counting the same passage more than once.
CREATE TABLE zotseek.chunks (
    item_pk         INTEGER NOT NULL,
    chunk_index     INTEGER NOT NULL CHECK (typeof(chunk_index) = 'integer' AND chunk_index >= 0),
    model_pk        INTEGER NOT NULL,
    source_type     TEXT NOT NULL CHECK (source_type IN ('summary', 'html', 'pdf', 'note')),
    chunk_text      TEXT,
    text_source     TEXT NOT NULL,
    embedding       TEXT NOT NULL CHECK (length(trim(embedding)) > 0),
    page_number     INTEGER,
    paragraph_index INTEGER,
    start_char      INTEGER,
    end_char        INTEGER,
    bbox            TEXT,
    note_key        TEXT,
    attachment_key  TEXT,
    PRIMARY KEY (item_pk, chunk_index, model_pk),
    FOREIGN KEY (item_pk)  REFERENCES items(item_pk)   ON DELETE CASCADE,
    FOREIGN KEY (model_pk) REFERENCES models(model_pk) ON DELETE RESTRICT,
    CONSTRAINT ck_chunks_paragraph CHECK (
        paragraph_index IS NULL OR
        (typeof(paragraph_index) = 'integer' AND paragraph_index >= 0)
    ),
    CONSTRAINT ck_chunks_start CHECK (
        start_char IS NULL OR (typeof(start_char) = 'integer' AND start_char >= 0)
    ),
    CONSTRAINT ck_chunks_end CHECK (
        end_char IS NULL OR (typeof(end_char) = 'integer' AND end_char >= 0)
    ),
    CONSTRAINT ck_chunks_range CHECK (
        start_char IS NULL OR end_char IS NULL OR end_char >= start_char
    ),
    CONSTRAINT ck_chunks_origin CHECK (
        (source_type = 'summary' AND note_key IS NULL AND attachment_key IS NULL)
        OR (source_type = 'note' AND note_key IS NOT NULL AND length(trim(note_key)) > 0
            AND attachment_key IS NULL)
        OR (source_type IN ('html', 'pdf') AND note_key IS NULL
            AND attachment_key IS NOT NULL AND length(trim(attachment_key)) > 0)
    ),
    CONSTRAINT ck_chunks_pdf_page CHECK (
        page_number IS NULL OR
        (source_type = 'pdf' AND typeof(page_number) = 'integer' AND page_number >= 1)
    )
);

-- @index idx_items_identity Stable item lookup. Retained from v33 pending review because the UNIQUE constraint already covers the same pair.
CREATE INDEX zotseek.idx_items_identity
    ON items (library_key, item_key);

-- @index idx_items_library_key Items in one library. Retained from v33.
CREATE INDEX zotseek.idx_items_library_key
    ON items (library_key);

-- @index idx_chunks_item_pk All passages of one parent across models. Retained from v33.
CREATE INDEX zotseek.idx_chunks_item_pk
    ON chunks (item_pk);

-- @index idx_chunks_page_number Passages by physical page. Retained from v33.
CREATE INDEX zotseek.idx_chunks_page_number
    ON chunks (page_number);

-- @index idx_item_models_scope Proposed lookup for one model, mode and note setting across items.
CREATE INDEX zotseek.idx_item_models_scope
    ON item_models (model_pk, indexing_mode, include_child_notes, item_pk);

-- @index idx_chunks_model_item_source Proposed lookup for passages by model, item and source type, including scoped removals.
CREATE INDEX zotseek.idx_chunks_model_item_source
    ON chunks (model_pk, item_pk, source_type);
