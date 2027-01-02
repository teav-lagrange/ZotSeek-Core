# Search availability, coverage and access

[Target behavior](README.md) · [Matrix](matrix.json) · Decisions A6 and A7

## What counts

For one explicit scope, active model, mode and child-note setting, count each parent once by `(library_key, item_key)`. For libraries and collections, use the Zotero API to include N0 and deduplicate overlapping selections. Label any count restricted to the local index.

Counts can overlap. **Searchable** requires a usable passage under the same model, provenance, access and source filters as semantic search. A keyword hit alone is insufficient. **Covered** requires current success for the exact request. Check more than the last success date. **Pending** counts parents with `needs_retry`, once per parent regardless of failed sources. Updates and unconfirmed reductions alone create no incidents.

`ready = searchable > 0`. The last column assumes a single parent.

| State | `searchable` | `covered` | `pending` | `ready` |
| --- | ---: | ---: | ---: | --- |
| N0 Unindexed | 0 | 0 | 0 | false |
| N1 ⚠︎ Initial failure | 0 | 0 | 1 | false |
| N2 ◌ Partial first coverage | 1 | 0 | 1 | true |
| N3 ✓ Satisfied | 1 | 1 | 0 | true |
| N4 ◐ Limited | 1 | 1 | 0 | true |
| N5 Verified empty | 0 | 1 | 0 | false |
| N6 ↻ Update needed | 0 or 1 | 0 | 0 | If searchable |
| N7 ⚠︎ Refresh failed | 0 or 1 | 0 | 1 | If searchable |
| N8 ⊘ Excluded | Underlying | Underlying | Underlying | If searchable |

N8 suspends indexing and masks the diagnostic. T51 still counts as (1, 0, 1). A filtered book (T116) leaves the denominator but retains its passages and status. Hide out-of-scope passages immediately, including disabled notes awaiting removal.

With unknown history, T112 retains searchable passages (1, 0, 0). A date alone leaves T113 UNKNOWN (0, 0, 0). Recheck before claiming N5.

Select work separately. The [model completion prompt](../../src/ui/model-preferences.ts#L20-L29) currently uses total minus covered. The target must also check eligibility, including suspended items. In T114–T115, two parents share a title. The pass repairs one. Corpus counts move from (2, 0, 2) to (2, 1, 1).

## Access changes

While a library loads or an identity remains unresolved, withhold affected results, flag incomplete counts and defer cleanup. Reassess without recording success. Confirmed group access loss excludes the group from all clients’ results and counts. Check [Find Similar](../../src/core/search-engine.ts#L327-L366) sources and candidates before ranking, even with cached vectors. Retain group data pending a separate purge policy. Before deleting item data, reconfirm identity and permanent deletion to protect restored items.

## Client compatibility

In v33, [JavaScript](../API.md#getstats) reports [passages across models](../../src/core/vector-store-sqlite.ts#L1750-L1799). `coverage.covered` counts markers for the active model and `coverage.total` counts local identities across models, excluding orphans. [REST and MCP](../../src/server/http-tools.ts#L261-L275) use `ready = coverage.covered > 0`. Preserve the [current contract](../../api/openapi.yaml#L551-L585) through the transition. Keep `api.isReady()` and `modelLoaded` for pipeline readiness.

For example, a searchable summary without a marker can give `ready=false` in v33. The same item in N2 gives `ready=true` under the target rule. A single verified empty item gives the reverse result if readiness is derived from coverage alone.

Introduce a shared, versioned block across JavaScript, REST and MCP with the target measures, model, mode, notes, scope, filters and completeness of resolution.
