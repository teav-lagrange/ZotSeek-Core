# ZotSeek-Core user guide

Start with [installation and your first search](../README.md#install-and-run-your-first-search). In Zotero 11, open **Settings → ZotSeek** to change the options below. ZotSeek follows the Zotero interface language and includes English, French and Simplified Chinese. This guide uses the English labels.

[Search](#search-and-open-results) · [Indexing](#choose-what-to-index) · [Status](#indexing-status-column) · [Settings](#adjust-search-and-passage-limits) · [Models](#choose-an-embedding-model) · [Maintenance](#update-repair-or-rebuild) · [Local data](#back-up-or-upgrade-an-index)

## Search and open results

Choose **Tools → ZotSeek** or click **Open ZotSeek** on the library toolbar. Type at least three characters and pause for half a second, or press **Enter** to search immediately.

| Choose | When you want to find |
| --- | --- |
| **Hybrid** | Both related ideas and exact words. The match icon distinguishes hits from both searches (🔗), semantic matches (🧠) and keyword matches (🔤). |
| **Semantic Only** | Passages related to a topic, even when the words differ. Only items indexed with the active model qualify. |
| **Keyword Only** | Words Zotero can find, including annotation comments. This can return papers outside the semantic index. |

The default keyword search covers **My Library** and accessible groups with indexed items. Choosing a collection to index does not restrict later searches to it.

### Read a match

Hover to preview the matching text. Click once to select a row. Double-click it or press **Enter** with the results table focused to open it.

**By Section** shows one row per paper. For a single query, **By Location** lists individual passages, so one paper can appear several times.

The **Section** column estimates what a PDF passage is about. For pages read directly from the PDF, ZotSeek checks the first 100 characters of each paragraph or split fragment for [keywords](SEARCH_ARCHITECTURE.md#section-aware-chunking). A paragraph under *Results* can display as **Content**. Check the original heading before citing it.

- A recorded PDF page opens in its source attachment. An annotation opens in its source attachment.
- A note match opens the child note if it still belongs to the paper. Otherwise ZotSeek selects the parent.
- **≈** marks an estimate or a page without a recorded PDF key. ZotSeek opens the parent paper for these results, for summaries and when the source is missing. To restore older page links, make the PDFs available locally and [run a repair](#update-repair-or-rebuild).

### Refine or repeat a search

- Use **+** for up to four queries. Multiple queries return one row per paper, using its best eligible match for each input.
- Choose **AND** to require every input. For example, a paper can match *machine learning* and *healthcare* even if it ranks 101st for the first query. ZotSeek applies **Results to show** after ranking the common papers. **Minimum** uses the weakest match, **Product** the geometric mean and **Average** the arithmetic mean.
- Choose **OR** to accept a match in any input. With the default limit of 20 results, ZotSeek considers the first 100 papers per input and uses each paper’s highest score.
- **Min similarity** filters semantic matches for each input. A keyword hit can still qualify, even if the [combined score](SEARCH_ARCHITECTURE.md#multi-query-search) falls below the threshold.
- Click the empty first field or press the down arrow there to recall a search. ZotSeek keeps the last ten distinct first-field queries that displayed results, including empty result sets. Additional fields and filters stay out of history. Choose **Clear search history** in the same list to remove the entries.

### Start from a paper or a passage

Right-click a paper and choose **Find Similar Documents**. To search from the reader, select text in a PDF and choose **Find Related Documents**. The selection replaces the current query, clears extra fields and excludes its source paper. Editing the first field or choosing a recent search removes that exclusion.

If a library is still loading or Zotero cannot locate a paper, ZotSeek temporarily leaves it out of results and flags incomplete counts in Settings. Repeat the search after loading. If a group becomes inaccessible, ZotSeek clears any open result list containing its papers. Run the search again to see the remaining papers. The group's index data stays on disk.

### Save a set of results

Choose **Save Results as Collection** to save the listed papers. For a subset, select the rows, right-click and choose **Add to Collection → New collection…**. If several libraries appear, choose the destination library. ZotSeek creates a collection at its root and reports items skipped from other libraries.

## Choose what to index

Right-click selected papers and choose **ZotSeek → Index Selected Items**. For one or more collections, right-click them and choose **ZotSeek → Index Current Collection**. This includes subcollections and processes each paper once.

To update a library, right-click a paper and choose **ZotSeek → Update Entire Library**. The command follows **Index scope**. The default, **My Library**, covers your personal library. **All libraries** adds your groups. This setting also controls automatic indexing. Narrowing the scope leaves existing entries in the index.

| Indexing mode | What it reads |
| --- | --- |
| **Full paper** (default) | Title, abstract, all HTML snapshots and every attached PDF, including supplements. Cached text retains its source key. Only verified physical pages receive page links. |
| **Abstract only** | Title and abstract. Useful for a quick first pass over a large collection. |

### Include child notes

**Also index child notes** is off by default. In either mode, it adds text from notes attached to a paper. Standalone notes, images inside notes and PDF annotation comments are outside this option.

- To add notes to papers already indexed, right-click a paper and choose **ZotSeek → Add Note Text to Existing Items**. Use **Update Entire Library** to pick up deleted notes or new papers.
- Turning the option off immediately hides note passages from semantic search. Switching to **Abstract only** hides PDF and HTML passages. Neither setting deletes anything. A manual pass lists excluded source types and asks before removing passages for the chosen items and model. The files and other models stay intact.
- **Automatically index new items** is off by default. When enabled, relevant changes can queue one automatic pass, even for papers without a PDF. The default delays are 10 seconds for additions and 60 seconds for note edits. A pending removal requires a manual decision. Automatic indexing skips that paper.

### Exclude a paper or remove it from the index

Under **Indexing → Exclusions**, set **Exclude tag** (default `zotseek-exclude`) and apply that tag to the paper in Zotero. Leave the field empty to disable tag filtering. The **Exclude books from indexing and search** option is on by default.

A tag prevents future indexing. Existing passages remain searchable. To remove them too, select the papers and choose **ZotSeek → Remove from Index**. This removes their passages across all models while keeping the Zotero items. The notification counts each paper actually removed once. Repeating the operation reports zero. Keyword search can still return those papers.

## Check indexing counts

Open **Settings → ZotSeek → Status**. **Items in the update scope** uses the displayed libraries, book filter, model, mode and child-note setting. Choose **Refresh Stats** after changing access or restoring files.

| Count | What it tells you |
| --- | --- |
| Total | How many distinct papers Zotero can identify in scope, including papers never indexed. |
| Searchable | How many have at least one usable passage for semantic search. |
| Covered | How many satisfy this request, including a verified empty read or text cut short only by a configured limit. |
| Open issues | How many still need a retry. A change awaiting its first update adds no incident. |

These counts overlap. Two papers with the same title and two unreadable PDFs can both be searchable by summary. Repairing one paper can give a successful report for that selection while Settings still shows one open issue in the library. A loading library or an unresolved paper makes the counts incomplete.

**Local index storage** counts saved passages for enabled sources across all accessible libraries and models. Refreshing the counts does not inspect every vector. Search and verification can uncover unreadable vectors. If a paper loses its last usable passage, it stops counting as searchable even while the stored rows remain. Use [Verify and Repair Index](#update-repair-or-rebuild) to check the data.

## Indexing status column

Use the column header menu in Zotero’s item list to show or hide **ZotSeek**. Each parent item shows its status for the active model, indexing mode and child-note setting. Hover over the cell, even when blank, for details. Notes and attachments have no separate indicator.

| Symbol | Meaning and next step |
| --- | --- |
| ✓ | All requested sources were indexed. |
| ◐ | A passage limit left some text out. For long documents, raise **Max chunks per paper** and run **Verify and Repair Index**. Notes have a separate limit. |
| ↻ | Indexed content changed or the new settings added sources. Run **Index Selected Items**. Changing only the DOI leaves the result unchanged. |
| ◌ | First indexing is incomplete. Some passages are searchable. Check the missing sources and retry. |
| ⚠︎ | First indexing failed with no searchable text, or an update or repair failed after an earlier success. The tooltip distinguishes the two and reports whether passages are searchable. Check the source and retry. |
| ⊘ | The exclusion tag suspends indexing. Removing it reveals the underlying status. |
| Blank | The tooltip distinguishes an unindexed item, a verified empty read, a check in progress and an unverified result. Run indexing again to verify an uncertain result. |

For example, switching from Summary to Full text adds work when a PDF is attached. If the file is unavailable, the summary can remain searchable (◌). A later failure **after Full text succeeded** shows ⚠︎. A further failed attempt keeps that warning.

If enabling notes or Full text adds no sources, the tooltip identifies the previous verified result until the next pass checks the new settings. After a restart, ZotSeek can still show an incident, but it no longer knows which source caused it. See the [state diagram](indexing/README.md#item-states).

## Adjust search and passage limits

| Setting | Default | Range | Effect |
| --- | ---: | ---: | --- |
| Results to show | 20 | 5–100 | Caps the result list. |
| Min similarity | 30% | 0–100% | Filters semantic matches only. Keyword matches can still appear. |
| Max tokens per chunk | 2,000 | 200–8,000 | Limits the estimated length of a document passage. |
| Max chunks per paper | 100 | 1–200 | Limits how many document passages to keep per paper. |

These fields take whole numbers. Values outside the range move to the nearest limit. Clearing a field restores its last valid value, including 0% similarity.

## Choose an embedding model

Under **Embedding Model**, the bundled `nomic-embed-text-v1.5` works offline and targets English. For multilingual text, choose a [multilingual model](SEARCH_ARCHITECTURE.md#curated-model-set) and confirm the download from Hugging Face.

Each model has its own coverage. Accept the prompt or choose **Complete the model** later under **Embedding Model**. The number on the button counts eligible papers that ZotSeek already knows about and that still need work for this request. A tag can suspend that work while the paper remains in the totals.

Switching back reuses saved passages. For example, after a title edit under model B, model A can need an update. Completing A checks papers flagged for update or retry. A newly added paper outside the local index needs **Update Entire Library** or **Index Selected Items**. Check [the counts](#check-indexing-counts) after the operation.

Under **Manage downloaded models**, removing a model also removes its embeddings. The bundled and active models cannot be removed.

### Use a local inference server

1. Start an OpenAI-compatible embedding server on this computer. Under **Local inference server**, enter its loopback URL, for example `http://127.0.0.1:1234`.
2. Enter an **API key** if required and click **Test connection**. Changing the URL clears the key field.
3. Choose an embedding model. Check the reported dimensions and any query or document prefixes required by the model. Click **Add model**, then select it under **Embedding Model**.

The server receives the text to embed, including queries and passages. Saved keys are stored in plain text in the Zotero profile. A server model has its own index even if its name matches a bundled model. See [server-backed embeddings](SEARCH_ARCHITECTURE.md#server-backed-embeddings).

## Update, repair or rebuild

| Goal | Action |
| --- | --- |
| Add papers or refresh edited titles, abstracts and enabled notes | Choose **Update Entire Library** in the ZotSeek submenu or **Update Index** in Settings. The pass checks the selected sources and skips unchanged, complete items after reading them. |
| Check a replaced PDF, a missing passage or a broken page link | Select the affected papers. Right-click and choose **ZotSeek → Verify and Repair Selected Items**. |
| Check all accessible papers already attempted with this model | Right-click a paper and choose **ZotSeek → Verify and Repair Index**. |
| Clear every model and start over in the selected libraries | Review the scope and the warning below before using **Rebuild Index** in Settings. |

For either repair command, choose **Abstract only** or **Full paper**. To include child notes, first enable note indexing in Settings, then leave **Include child notes** checked in the dialog. The choice applies to this repair. Search still follows your preferences. For example, you can restore PDF links with **Full paper** while keeping **Abstract only** as your usual search scope. ZotSeek asks again before removing passages outside the chosen scope.

The results window identifies the request, the papers checked and the number repaired. Expand the window or scroll through the details to find a source key, affected pages when known and the next action. A limit means that only part of the text was requested. Raise **Max chunks per paper** and repair again if needed. If a vector could not be calculated, check the selected model or server before retrying. Close the window when finished. ZotSeek keeps no per-source failure history.

If only part of a PDF can be read on the first pass, you can still search the summary and the readable pages. If the PDF and its cache are unavailable, the summary alone can be searched. Once the PDF is readable, choose full-text indexing and run **Update Index** or **Verify and Repair Index** to complete the item. No title edit is needed. Repair includes failed attempts with no passages. Use **Index Selected Items** or **Update Index** for papers never attempted with this model. A blank page read successfully does not prompt a retry.

If a refresh fails, ZotSeek keeps the earlier title, passages and page links together. It remembers the last success and marks the paper for retry. A readable supplement cannot replace a missing main PDF. A confirmed deletion still removes the deleted source’s passages. Zotero may temporarily be unable to resolve a child or library. Restore access and run **Update Index** or **Verify and Repair Index** to check the whole paper again.

> [!WARNING]
> **Clear Index** removes saved passages and last-run details for every model and library. **Rebuild Index** clears the same data, then indexes only eligible items in the confirmed scope with the active model. Declining either confirmation, finding no eligible items or failing to load the model leaves the existing index intact. Stopping after the clear can leave partial coverage.

Use **Refresh Stats** to check storage totals. **Compact Database** reclaims free space after deletions. The button estimates the saving from 10 MiB upward and refreshes after compaction. Automatic compaction runs during idle time when enough space can be reclaimed.

### Resume an interrupted job

Use **Pause** and **Resume** during a run. ZotSeek saves completed batches of up to ten items. Clicking **Cancel** or closing the progress window yourself keeps those batches and cancels the startup offer for that job.

If you quit Zotero or disable Core during a library or collection job, the initial item count matters.

| Items at the start | What happens after a restart |
| --- | --- |
| 24 or fewer | Start the update again yourself. ZotSeek skips unchanged, complete items. |
| 25 or more | ZotSeek can save the scope of the job. At startup it asks you to confirm the settings before rechecking the current items from the beginning. |

Adding note text uses the same threshold. Resuming a rebuild never clears the index again. **Index Selected Items** and [JavaScript requests](API.md#retry-an-interrupted-call) have no startup offer.

**Repair can resume even for one paper.** At startup confirm the original model, mode, note setting and scope. ZotSeek rechecks the selected papers or the accessible index from the beginning with the current passage limits. It skips rewriting verified, unchanged results. If necessary, switch back to the original model, restore library access or re-enable notes before restarting. Beginning a different repair can replace a pending request only after confirmation.

## Back up or upgrade an index

Use a **dedicated Zotero 11 test profile with its own data directory** for alpha-10 development builds. A separate profile alone can still point at an existing data directory. Quit Zotero before making a backup. Zotero Sync does not include this local index.

Core creates `zotseek-core-v34.sqlite` and checks its schema and owner on every open. Index a test collection to populate it. The published alpha-9 uses `zotseek-core.sqlite`. Core leaves that file, `zotseek.sqlite` and their sidecars untouched. There is no migration or automatic import. If the new file fails validation, preserve it for diagnosis and test in a fresh directory. Leave `zotero.sqlite` alone.

### Privacy and removal

- The bundled model runs locally. Search history and saved server credentials are in your Zotero profile. Optional model downloads require network access.
- **AI Agent Access** is off by default. Review [MCP and REST access](MCP.md#security) before allowing clients to read passages. Clients can retain or forward results.
- Disabling or upgrading preserves the index and preferences. Uninstalling removes a closed, verified Core v34 index and clears ZotSeek preferences, including history and keys. A file with unresolved SQLite sidecars is left for inspection. Zotero items, downloaded models, migration backups and copies held by clients remain.

For diagnostics, open **Help → Debug Output Logging → View Output** and look for `[ZotSeek]` or a component name such as `[ZotSeek:IndexColumn]`. Review logs before sharing them.
