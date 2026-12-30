# ZotSeek-Core

Search your Zotero library by meaning, by keyword or both. Find related papers from an item or a PDF selection, then preview the passages that match. The bundled model works offline.

**Requires Zotero 11.x.** [Downloads and release notes](https://github.com/teav-lagrange/ZotSeek-Core/releases). Alpha-7 is for testing. It keeps readable PDF pages searchable after a partial first pass and can offer to resume interrupted library indexing jobs of at least 25 items when Zotero restarts.

**Index compatibility.** Core uses its own v33 file. Only v10 can be imported. Alpha-2 users must [back up and set aside the v11 index](docs/USER_GUIDE.md#back-up-or-upgrade-an-index) before rebuilding.

## Install and run your first search

> [!IMPORTANT]
> ZotSeek-Core shares the original ZotSeek plugin ID. Installing it replaces ZotSeek in the same profile. Try the alpha in a separate profile. [Back up your index](docs/USER_GUIDE.md#back-up-or-upgrade-an-index) before switching an existing profile.

1. **Install the XPI.** Download the `.xpi` asset from the release you want. In Zotero, open **Tools → Plugins**, click the gear and choose **Install Plugin From File…**. Select the file and restart if prompted. Updates are manual. Install each new XPI the same way.
2. **Index a collection.** Right-click a small collection and choose **ZotSeek → Index Current Collection**. This includes subcollections. Wait for indexing to finish.
3. **Search.** Open **Tools → ZotSeek**, enter a topic such as *explainability of AI predictions* and click **Search**. Hover over a match to preview the passage. Double-click to open the result.

![A hybrid search for explainability of AI predictions with a matching passage highlighted](docs/images/search-dialog-by-section-hover.png)

## What to expect

- **Coverage.** Indexing a collection does not limit searches to it. Hybrid search can include keyword matches from outside the index. Choose **Semantic Only** to search passages indexed with the active model.
- **Languages.** The bundled model works best in English. For a multilingual collection, [choose another model](docs/USER_GUIDE.md#choose-an-embedding-model) and index the items with it.
- **Privacy.** ZotSeek keeps its index and search history on your computer. [AI Agent Access over MCP and REST](docs/MCP.md#security) is off by default. Enabling it lets local clients read full matching passages. They may forward them to external services.

## Documentation

| I want to… | Read |
| --- | --- |
| Search, change settings or repair an index | [User guide](docs/USER_GUIDE.md) |
| Connect an AI client | [MCP setup](docs/MCP.md#setup) · [Available tools](docs/MCP.md#mcp-tools) · [Data access](docs/MCP.md#security) |
| Write a script or integrate another plugin | [REST](docs/REST.md) · [OpenAPI 3.1.2 contract](api/openapi.yaml) · [JavaScript API](docs/API.md) |
| Understand ranking, storage and performance | [Search architecture](docs/SEARCH_ARCHITECTURE.md) |
| Build or contribute | [Local build](docs/DEVELOPMENT.md#build-and-test) · [API generation](docs/DEVELOPMENT.md#local-api-reference) · [Contributing](CONTRIBUTING.md) |
| Review changes | [Changelog](CHANGELOG.md) |

Some screenshots, technical notes and measurements come from earlier versions of ZotSeek. They may differ from this alpha.

ZotSeek-Core is a fork of José Fernandes’s ZotSeek, maintained by Lagrange (by TEAV Inc.). The [package](package.json) declares an MIT license.
