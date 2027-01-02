# SQLite schema v33

**ZotSeek-Core 2.1.0-alpha-8.2 · Fresh index**

Core stores its index in `zotseek-core.sqlite` in the Zotero data directory.
It attaches this file as `zotseek` on Zotero’s connection. The five tables
below belong to that file. For an existing index, see
[backup and upgrade instructions](USER_GUIDE.md#back-up-or-upgrade-an-index).

[Annotated SQL](schema/v33.sql) · [Table catalog (JSON)](v33-tables.json) ·
[Column dictionary (CSV)](v33-columns.csv) · [ER diagram](#relationships) ·
[Merise model](#logical-data-model)

[SQLite v34](database/v34.md) has an isolated store for a fresh test index.
The [transaction checks](database/v34.md#transaction-checks-in-zotero-11) exercise
it separately. The running plugin uses v33 until [#229](https://github.com/teav-lagrange/ZotSeek-Core/issues/229).

| Table | What one row represents |
| --- | --- |
| `items` | A Zotero item identified by the unique pair `(library_key, item_key)`. All models share this snapshot. |
| `chunks` | A passage and its embedding at one position for one item and model. |
| `item_models` | Recorded indexing coverage for one item and model. |
| `metadata` | An index setting, the schema version or the owner. |
| `orphan_items` | A legacy diagnostic for an unresolved identity, keyed by `item_pk`. |

Normal indexing leaves `orphan_items` empty in a fresh v33 index. Importing
a compatible v10 index can preserve diagnostics from the v8 migration.
The purge counter reports the number of rows in `items` where
`library_key = 'orphan'`.

## Relationships

The ER diagram selects 15 fields. The solid lines are the two foreign keys
to `items.item_pk`. Both declare `ON DELETE CASCADE`. Dashed lines show
associations that Core handles without a foreign key.

For example, after a partial first pass, `chunks` can contain searchable
passages with no matching `item_models` row. To read coverage, match both
`item_pk` and `model_id`. The model recorded on the shared `items` row
can differ from the active model.

[Mermaid](database/README.md#relationships) · [Source](database/v33-er.mmd) ·
[SVG](database/v33-er.svg) · [PNG](database/v33-er.png)

[![ER diagram of the five tables, with two declared foreign keys and two optional associations](database/v33-er.png)](database/v33-er.svg)

## Logical data model

> [!NOTE]
> **Merise** is an information systems analysis and design methodology that
> separates data modeling from process modeling. Its approach to data modeling
> progresses through three levels (conceptual, logical, and physical).
>
> The **logical data model** (MLD in French, or LDM in English) translates the
> conceptual model into a structured representation—such as tables, columns,
> and keys in a relational database—while remaining independent of a particular
> database management system.
>
> See Wikipedia’s articles on [Merise](https://en.wikipedia.org/wiki/Merise)
> and the [logical data model](https://en.wikipedia.org/wiki/Logical_schema).

The Merise model shows all 38 columns. Underlined fields form each primary
key in the order shown. `U1` marks the two fields that are unique together.
Core resolves [note](SEARCH_ARCHITECTURE.md#note-identity) and
[PDF](SEARCH_ARCHITECTURE.md#pdf-sources) keys in the parent’s Zotero library.

[Mermaid](database/README.md#logical-data-model) · [Source](database/v33-mld.mmd) ·
[SVG](database/v33-mld.svg) · [PNG](database/v33-mld.png)

[![Merise model with ordered keys, the unique item identity and nullability for every column](database/v33-mld.png)](database/v33-mld.svg)

## Reading the catalogs

The JSON lists each table’s ordered columns, constraints, foreign key
actions and indexes. Of the ten indexes, six come from `CREATE INDEX`
(`c`), three from primary keys (`pk`) and one from `UNIQUE` (`u`).

The UTF-8 CSV projects the JSON into 38 rows of 21 fields. Column and key
positions start at 1. A `pk_position` of 0 means the column is outside the
primary key. An empty `default_sql` field (JSON `null`) means the DDL omits
a default.

`declared_not_null` records the SQL declaration. `nullable` tells you
whether SQLite can store NULL in the column.

| Diagram label | Columns | Result of a plain `INSERT` with an explicit NULL |
| --- | ---: | --- |
| `NOT NULL` | 25 | SQLite rejects the insert. |
| `NOT NULL¹` | 2 | SQLite assigns an integer to `items.item_pk` or `orphan_items.item_pk`. Both alias the rowid. |
| `NULL` or `NULL²` | 11 | SQLite accepts NULL. The logical model requires `metadata.key`, but this ordinary rowid table permits NULL in its text primary key. |

For the seven columns declared `NOT NULL DEFAULT 0`, `INSERT OR REPLACE`
stores 0 when given an explicit NULL. The other 18 columns with an explicit
`NOT NULL` constraint have no default, so SQLite still rejects the insert.

## Checking the reference

The [store](../src/core/vector-store-sqlite.ts) creates the tables and
indexes. In the same transaction, [`stampCore`](../src/core/index-schema.ts)
writes `schema_version = '33'` and `schema_owner = 'zotseek-core'`.
The annotated SQL documents the structure only. To inspect it from the
repository root, use two in-memory databases.

```sh
sqlite3 :memory: "ATTACH ':memory:' AS zotseek" ".read docs/schema/v33.sql" ".schema"
```

When the schema changes, compare `createTables` and `createIndexes` with
the annotated SQL first. Use its comments for the catalogs and its keys
and constraints for both diagrams. Check the dashed associations against
the store. The document revision is the first eight hex digits of the
SQL file’s SHA-256 with LF line endings. The JSON records the full digest.
