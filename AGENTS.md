# ZotSeek-Core engineering rules

Use English for code, documentation and commit messages. Target Zotero 11 or later. Do not access the original upstream ZotSeek repository. Work against this fork and its local history.

**No monkey patching.** Never replace, wrap or redefine existing Zotero methods, shared service methods or third-party prototypes at runtime. Use documented extension APIs, event listeners, dependency injection and isolated test doubles. Register only unclaimed resources and remove only resources owned by this plugin.

Keep one search service and one indexing writer. Preserve the JavaScript fallback, store identity and transaction boundaries. Keep self-tests in the development entry only. Use native Zotero diagnostics and keep Toolkit imports confined to the virtualized results table.

Run `npm test`, `npm run typecheck`, `npm run check:versions`, `npm run build` and `npm run build:dev` after architectural changes. Use disposable profiles and synthetic data for runtime checks.

## Git Flow

- Branch from the latest `develop` and open routine PRs back to it. Reserve `main` for releases and urgent fixes. Use merge commits on both protected branches.
- Write short, clear PRs in English. Explain what changes and why. Link to existing details and let CI report its own results.
- Keep CI light during integration. Keep all `release/*` branches and published tags.
- Follow [CONTRIBUTING.md](CONTRIBUTING.md) for branch names, cleanup and publishing.
