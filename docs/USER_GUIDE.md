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
| **Full paper** (default) | Title, abstract and available document text. On the first pass, ZotSeek uses the first PDF with readable pages. Cached text can provide passages with estimated locations. |
| **Abstract only** | Title and abstract. Useful for a quick first pass over a large collection. |

### Include child notes

**Also index child notes** is off by default. In either mode, it adds text from notes attached to a paper. Standalone notes, images inside notes and PDF annotation comments are outside this option.

- To add notes to papers already indexed, right-click a paper and choose **ZotSeek → Add Note Text to Existing Items**. Use **Update Entire Library** to pick up deleted notes or new papers.
- Turning the option off keeps existing passages searchable. Update and Repair skip new and edited note text, including edits waiting for automatic indexing. If you delete a note in Zotero, the next successful update or repair of that paper removes its passages. To remove all note text from selected papers, turn the option off, remove those papers from the index and index them again.
- **Automatically index new items** is off by default. When enabled, **Delay before indexing** sets the wait after the last addition (10 seconds by default). With child notes enabled, ZotSeek also waits 60 seconds after the last note edit before updating the parent. Enter a number from 1 to 300 seconds for each delay.

### Exclude a paper or remove it from the index

Under **Indexing → Exclusions**, set **Exclude tag** (default `zotseek-exclude`) and apply that tag to the paper in Zotero. Leave the field empty to disable tag filtering. The **Exclude books from indexing and search** option is on by default.

A tag prevents future indexing. Existing passages remain searchable. To remove them too, select the papers and choose **ZotSeek → Remove from Index**. This removes their passages across all models while keeping the Zotero items. The notification counts each paper actually removed once. Repeating the operation reports zero. Keyword search can still return those papers.

## Indexing status column

Use the column header menu in Zotero’s item list to show or hide **ZotSeek**. The column reflects coverage for the active model.

| Symbol | Meaning and next step |
| --- | --- |
| ✓ | ZotSeek recorded coverage for this model. An earlier result can remain after a failed update. |
| ◐ | A passage limit left some text out. For long documents, raise **Max chunks per paper** and run **Verify and Repair Index**. Notes have a separate limit. |
| ↻ | The parent item changed after indexing. ZotSeek compares the timestamps in UTC. Run **Update Entire Library** to check for changes. |
| ⊘ | The configured exclusion tag applies, even if earlier passages are still stored. |
| Blank | No recorded coverage for this model, or a child row. A partially indexed paper may already appear in search. |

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

Each model has its own coverage. Accept the prompt to index eligible papers already known to ZotSeek that lack coverage for the selected model. If you decline, use **Index remaining items** later. Check the coverage count under **Embedding Model** and review any warnings.

Switching back reuses saved passages. For example, if you edited a title under another model and added a paper that ZotSeek has never indexed, **Index remaining items** can miss both. Run **Update Entire Library** for new and edited papers. **Refresh Stats** shows stored totals across models.

Under **Manage downloaded models**, removing a model also removes its embeddings. The bundled and active models cannot be removed.

### Use a local inference server

1. Start an OpenAI-compatible embedding server on this computer. Under **Local inference server**, enter its loopback URL, for example `http://127.0.0.1:1234`.
2. Enter an **API key** if required and click **Test connection**. Changing the URL clears the key field.
3. Choose an embedding model. Check the reported dimensions and any query or document prefixes required by the model. Click **Add model**, then select it under **Embedding Model**.

The server receives the text to embed, including queries and passages. Saved keys are stored in plain text in the Zotero profile. A server model has its own index even if its name matches a bundled model. See [server-backed embeddings](SEARCH_ARCHITECTURE.md#server-backed-embeddings).

## Update, repair or rebuild

| Goal | Action |
| --- | --- |
| Add papers or refresh edited titles, abstracts and enabled notes | Choose **Update Entire Library** in the ZotSeek submenu or **Update Index** in Settings. Complete, unchanged items skip PDF extraction. |
| Check a replaced PDF, restore page links or retry incomplete coverage | Right-click a paper and choose **ZotSeek → Verify and Repair Index**. This checks the active model’s entire index, skipping excluded items and using each paper’s previous mode and note coverage. It can take time to reread the files. |
| Apply a new indexing mode throughout the selected libraries | Review the scope and the warning below before using **Rebuild Index** in Settings. |

If only part of a PDF can be read on the first pass, you can still search the summary and the readable pages. If the PDF and its cache are unavailable, the summary alone can be searched. Once the PDF is readable, choose full-text indexing and run **Update Index** or **Verify and Repair Index** to complete the item. No title edit is needed. If the first pass saved no passages at all, use **Update Index**. Repair checks only items already in the index. A blank page read successfully does not prompt a retry.

Once ZotSeek has indexed pages from a PDF, it keeps using that attachment even if a supplement moves to the top of the list. If the PDF or its page information is unavailable, ZotSeek warns you and keeps the searchable passages and their page links. Restore access and run **Update Index** again. If only the file contents changed, run **Verify and Repair Index**.

If a paper is temporarily unavailable, manual repair can still check other accessible papers. Run repair again when the missing paper returns.

If Zotero cannot identify a paper’s attachments or notes, repair keeps its passages and leaves incomplete coverage pending. The same applies when note indexing is on and a required note cannot be read. With note indexing off, repair can recover PDF pages using the previously saved note passages. Run **Verify and Repair Index** again once any missing data is available.

If you remove the indexed PDF from the paper in Zotero, the next full update can select another PDF without a title edit. If the replacement is still offline, the old links are removed. Run **Update Index** when the new file is available.

> [!WARNING]
> **Clear Index** removes saved passages and last-run details for every model and library. **Rebuild Index** clears the same data, then indexes only eligible items in the confirmed scope with the active model. Declining either confirmation, finding no eligible items or failing to load the model leaves the existing index intact. Stopping after the clear can leave partial coverage.

Use **Refresh Stats** to check storage totals. **Compact Database** reclaims free space after deletions. The button estimates the saving from 10 MiB upward and refreshes after compaction. Automatic compaction runs during idle time when enough space can be reclaimed.

### Resume an interrupted job

Use **Pause** and **Resume** during a run. ZotSeek saves completed batches of up to ten items. Clicking **Cancel** or closing the progress window yourself keeps those batches and cancels the startup offer for that job.

If you quit Zotero or disable Core during a library or collection job, the initial item count matters.

| Items at the start | What happens after a restart |
| --- | --- |
| 24 or fewer | Start the update again yourself. ZotSeek skips unchanged, complete items. |
| 25 or more | ZotSeek can save the scope of the job. At startup it checks the current items from the beginning. If work remains, it asks for confirmation before indexing. |

Resuming a rebuild never clears the index again. Adding note text and repairing the index use the same threshold. A resumed repair rechecks the indexed items for the same model. **Index Selected Items** and [JavaScript requests](API.md#retry-an-interrupted-call) have no startup offer.

## Back up or upgrade an index

Core stores text and embeddings in `zotseek-core.sqlite` (schema 33). Quit Zotero and back up the data directory first. Zotero Sync does not include this index.

- **New installation** — Core creates a v33 index.
- **Compatible v10** — If the Core file is absent, Core imports a consistent snapshot of `zotseek.sqlite` into a separate file. Allow disk space for both files. The original remains intact. Run **Verify and Repair Index** with local PDFs available to recover page links.
- **Alpha-2 (v11) or any other unsupported index** — Core refuses the file. With Zotero closed, back up and move the incompatible index and its matching `-wal`, `-shm` and `-journal` files out of the data directory. Leave `zotero.sqlite` alone. Restore a compatible v10 backup or restart and reindex. Changing the version number cannot convert a database.

Core always uses an existing valid Core file first. It will never merge the two files. After uninstall, an old v10 file left in place can be imported again.

### Privacy and removal

- The bundled model runs locally. Search history and saved server credentials are in your Zotero profile. Optional model downloads require network access.
- **AI Agent Access** is off by default. Review [MCP and REST access](MCP.md#security) before allowing clients to read passages. Clients can retain or forward results.
- Disabling or upgrading preserves the index and preferences. Uninstalling removes only a verified Core v33 index, its SQLite sidecars and ZotSeek preferences, including history and keys. Zotero items, downloaded models, migration backups and copies held by clients remain.

For diagnostics, open **Help → Debug Output Logging → View Output** and look for `[ZotSeek]` or a component name such as `[ZotSeek:IndexColumn]`. Review logs before sharing them.
