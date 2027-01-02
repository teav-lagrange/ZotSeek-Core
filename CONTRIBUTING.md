# Git Flow for ZotSeek-Core

Use English for changes and pull requests. See the [engineering rules](AGENTS.md) and [local build instructions](docs/DEVELOPMENT.md#build-and-test).

## Everyday changes

Start a short branch from the latest `develop`. Use `fix/`, `feature/`, `refactor/`, `perf/` or `docs/` with a descriptive name. Keep related code, tests and documentation together.

Open a pull request to `develop`. Follow the [short PR guidelines](AGENTS.md#git-flow). Mention any manual checks or gaps that matter for review.

Both `develop` and `main` require a pull request and a merge commit. After merging, delete a temporary branch only when its tip is included in the target and no open PR still needs it. Keep all `release/*` branches and published tags.

## SQLite schema

1. Review the [annotated SQL](docs/schema/v34.sql) and [initializer](src/core/index-schema-v34.ts) together. The XPI embeds the SQL. Keep initialization, ownership checks and the [writer](src/core/index-write-v34.ts) consistent.
2. Follow [Maintaining the reference](docs/database/v34.md#maintaining-the-reference) and verify the catalogs, Mermaid diagrams, SVG and PNG exports. Keep [v33](docs/DATABASE.md#sqlite-schema-v33) as the alpha-9 baseline.
3. Run `npm test -- v34` and test a fresh index in a disposable Zotero 11 profile. The `docs:check` command covers the API only.

## REST and MCP

1. Edit [the local API contract](api/openapi.yaml) using [OpenAPI 3.1.2](https://spec.openapis.org/oas/v3.1.2.html). For setup or usage changes, edit [the MCP guide template](api/mcp-guide.md).
2. Check the mapping for each affected tool. Core uses the local extensions `x-mcp` to identify GET operations exposed as tools and `x-mcp-name` to map query parameters to tool arguments. For example, `q` becomes `query` for `search`. The POST operation on `/zotseek/mcp` lists the supported protocol versions. Use the tools specification for the negotiated version, such as [MCP 2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18/server/tools).
3. Run `npm run docs:generate`. Review and commit any changes to [REST.md](docs/REST.md), [MCP.md](docs/MCP.md) and [mcp-contract.json](src/server/mcp-contract.json) with their sources. See [Local API reference](docs/DEVELOPMENT.md#local-api-reference).
4. Run `npm run docs:check` and `npm test`. If you tested a client in Zotero, report the client, negotiated protocol version and observed result separately.

## Releases and urgent fixes

1. When the scope is ready, branch from `develop` as `release/v<version>`. For an urgent fix to the published version, branch from `main` as `hotfix/<name>`.
2. Finalize the changelog and run `npm run release -- <version>` on that branch, omitting the leading `v` from the argument. Review the version changes and test the XPI in a disposable Zotero profile.
3. Merge the PR into `main` after the full checks pass. Tag the merge commit as `v<version>`. Build and package the XPI from that tag and publish it manually on GitHub. Mark preview versions as pre-releases.
4. Merge `main` back into `develop` by PR so the next cycle includes every release fix.

## Alpha checks

The [CI workflow](.github/workflows/ci.yml) runs a quick check on PRs into `develop` and the full release checks on PRs into `main` or manual runs. Pushes alone do not start a second run.
