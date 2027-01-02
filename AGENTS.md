# ZotSeek-Core engineering rules

Use English for code, documentation and commit messages. Target Zotero 11 or later.

See [how OpenAI Codex reads AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md). Check the instructions that apply to the directory you are working in.

**No monkey patching.** Never replace, wrap or redefine existing Zotero methods, shared service methods or third-party prototypes at runtime. Use documented extension APIs, event listeners, dependency injection and isolated test doubles. Register only unclaimed resources and remove only resources owned by this plugin.

Keep one search service and one indexing writer. Preserve the JavaScript fallback, store identity and transaction boundaries. Keep self-tests in the development entry only. Use native Zotero diagnostics and keep Toolkit imports confined to the virtualized results table.

Run `npm test`, `npm run typecheck`, `npm run check:versions`, `npm run build` and `npm run build:dev` after architectural changes. Use disposable profiles and synthetic data for runtime checks.

## SQLite schema

Use the [annotated v34 SQL](docs/schema/v34.sql) as the reference for a fresh index. The [initializer](src/core/index-schema-v34.ts) uses its creation statements on a dedicated connection. Keep legacy files intact. Follow the [SQLite review steps](CONTRIBUTING.md#sqlite-schema) when the schema or a field’s meaning changes.

## Local API changes

Edit [the OpenAPI contract](api/openapi.yaml) for REST operations and MCP tool definitions. Edit [the MCP guide template](api/mcp-guide.md) for client instructions. Follow the [generation and review steps](CONTRIBUTING.md#rest-and-mcp). Keep manual edits in the source files.

## Git Flow

- Branch from the latest `develop` and open routine PRs back to it. Reserve `main` for releases and urgent fixes. Use merge commits on both protected branches.
- Write short, clear PRs in English. Explain what changes and why. Link to existing details and let CI report its own results.
- Keep CI light during integration. Keep all `release/*` branches and published tags.
- Follow [CONTRIBUTING.md](CONTRIBUTING.md) for branch names, cleanup and publishing.
