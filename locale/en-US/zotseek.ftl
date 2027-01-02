# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

## Context menu items

zotseek-menu-findRelated = Find Related Documents

## Toolbar

zotseek-toolbar-openZotSeek = Open ZotSeek
zotseek-toolbar-findSimilar = Find Similar Documents

## Index status column

zotseek-column-notIndexed = Not yet indexed with these settings.
zotseek-column-firstFailed = First indexing failed. No passages are searchable. Retry indexing.
zotseek-column-firstIncomplete = First indexing incomplete. Some passages are searchable. Retry indexing to recover missing text.
zotseek-column-indexed = All requested sources indexed.
zotseek-column-limited = Passage limit reached. Raise the limit and repair the index to include more text.
zotseek-column-empty = Indexing complete. No usable text found in any requested source.
zotseek-column-updateNeeded = Index update needed. No passages are searchable.
zotseek-column-updateNeededSearchable = Index update needed. Some passages are searchable.
zotseek-column-updateFailed = Index update or repair incomplete. No passages are searchable. Check the sources and try again.
zotseek-column-updateFailedSearchable = Index update or repair incomplete. Some passages are searchable. Check the sources and try again.
zotseek-column-excluded = Indexing suspended by the exclusion tag. Remove the tag to resume.
zotseek-column-unknown = Index status unverified. Update the index to check.
zotseek-column-loading = Checking index status…
zotseek-column-previous = This result reflects the previous settings. No new sources were found. The next pass will verify the new settings.

## Preference pane

zotseek-pref-title = ZotSeek
zotseek-pref-indexStatistics = Local index storage · All models
zotseek-counts-title = Items in the update scope
zotseek-counts-user = { zotseek-pref-indexScopeUser.label }
zotseek-counts-all = { zotseek-pref-indexScopeAll.label }
zotseek-counts-selection = Items in this operation
zotseek-counts-summary = Summary
zotseek-counts-full = Full text
zotseek-counts-withNotes = With child notes
zotseek-counts-withoutNotes = Without child notes
zotseek-counts-withBooks = With books
zotseek-counts-withoutBooks = Without books
zotseek-counts-total = Total
zotseek-counts-searchable = Searchable
zotseek-counts-covered = Covered
zotseek-counts-pending = With open issues
zotseek-counts-help = An item can be searchable while an issue remains open. Coverage includes verified empty items and text limited by your settings.
zotseek-counts-totals = Total { $total } · Searchable { $searchable } · Covered { $covered } · With open issues { $pending }
zotseek-counts-ready = Passages are available for semantic search.
zotseek-counts-notReady = The items counted have no searchable passages.
zotseek-counts-empty = No items in this scope.
zotseek-counts-unresolved = No items could be verified yet.
zotseek-counts-unavailable = Item counts are unavailable.
zotseek-pref-incompleteScope = Counts are incomplete. Some libraries or items are temporarily unavailable. Refresh to check again.
zotseek-pref-papersIndexed = Items with passages
zotseek-pref-totalChunks = Total Chunks
zotseek-pref-storageUsed = Storage Used
zotseek-pref-storageHelp = Passage counts include enabled sources across all models and accessible libraries, even when a vector is unreadable. Storage includes the entire database file.
zotseek-pref-model = Model:
zotseek-pref-avg = Avg:
zotseek-pref-chunksPerPaper = chunks/paper
zotseek-pref-lastIndexed = Last indexed:
zotseek-pref-refreshStats =
    .label = Refresh Stats
zotseek-pref-compactDatabase =
    .label = Compact Database
zotseek-pref-reclaimMiB =
    .label = Compact Database (reclaim { $size } MiB)
zotseek-pref-reclaimGiB =
    .label = Compact Database (reclaim { $size } GiB)
zotseek-indexing-skippedRemoved = Skipped { $count } removed items
zotseek-pref-autoCompact =
    .label = Compact automatically when Zotero is idle
zotseek-pref-autoCompactDesc = Runs only when there is meaningful space to reclaim and no indexing is in progress.
zotseek-pref-indexingMode = Indexing Mode
zotseek-pref-abstractOnly = Abstract only
zotseek-pref-abstractOnlyMenu =
    .label = Abstract only (faster)
zotseek-pref-abstractSpeed = Fast • ~1 chunk per paper
zotseek-pref-abstractDesc = Indexes title + abstract. Good for finding papers by topic.
zotseek-pref-fullPaper = Full paper
zotseek-pref-fullPaperMenu =
    .label = Full paper (more thorough)
zotseek-pref-fullSpeed = Thorough • ~1-2 chunks per page
zotseek-pref-fullDesc = Indexes the title, abstract, all HTML snapshots and every PDF, including supplements.
zotseek-pref-indexNotes =
    .label = Also index child notes
zotseek-pref-indexNotesDesc = Each attached note is a separate source. Turning this off immediately hides note passages. Run Update to confirm their removal.
zotseek-pref-mcpServer = AI Agent Access
zotseek-pref-mcpServerLabel =
    .label = Allow AI agents to search your library (local MCP server)
zotseek-pref-mcpServerDesc = Local apps can read search results, including full passages. Connected clients may share them with external services.
zotseek-pref-mcpServerUrl = Connect with:
zotseek-pref-mcpServerWarning = Zotero’s HTTP port is unavailable. In Settings → Advanced, choose Enable and Restart if the HTTP server is disabled. The library API can stay off.
zotseek-pref-autoIndexing = Auto-Indexing
zotseek-pref-autoIndexLabel =
    .label = Automatically index new items
zotseek-pref-autoIndexDesc = Index new papers and relevant changes in the background, including papers without PDFs.
zotseek-pref-delayLabel = Delay before indexing:
zotseek-pref-seconds = seconds
zotseek-pref-delayDesc = Wait this long after the last item is added before starting auto-indexing.
zotseek-pref-noteDelayLabel = Delay before re-indexing an edited note:
zotseek-pref-noteDelayDesc = Wait this long after the last change to a note before re-indexing its parent item.
zotseek-pref-indexScope = Index scope
zotseek-pref-indexScopeUser =
 .label = My Library
zotseek-pref-indexScopeAll =
 .label = All libraries
zotseek-pref-indexScopeDesc = Choose which libraries are included when updating or auto-indexing the index.
zotseek-pref-searchSettings = Search Settings
zotseek-pref-resultsToShow = Results to show
zotseek-pref-resultsToShowDesc = How many matches to display (5-100)
zotseek-pref-minSimilarity = Min similarity
zotseek-pref-minSimilarityDesc = % — Filters weak semantic matches (0-100). Applies to meaning-based matches only; a keyword match is never filtered by it.
zotseek-pref-advancedSettings = Advanced Settings
zotseek-pref-maxTokens = Max tokens per chunk
zotseek-pref-maxTokensDesc = Chunk size ceiling (200-8000)
zotseek-pref-maxChunks = Max chunks per paper
zotseek-pref-maxChunksDesc = Limit for long documents (1-200)
zotseek-pref-excludeBooks =
    .label = Exclude books from indexing and search
zotseek-pref-excludeBooksDesc = Hides books already in the index. Turn this off to include them in results again.
zotseek-pref-excludeTag = Exclude tag
zotseek-pref-excludeTagDesc = Skip tagged items during indexing. Saved passages remain searchable. Leave empty to disable.
zotseek-pref-actions = Actions
zotseek-pref-updateIndex =
    .label = Update Index
zotseek-pref-recommended = ✓ Recommended
zotseek-pref-updateIndexDesc = Recheck the selected sources for each paper, including previously unavailable files.
zotseek-pref-rebuildIndex =
    .label = Rebuild Index
zotseek-pref-rebuildIndexDesc = Clear the index for all libraries and models, then index eligible items in the selected scope with the active model.
zotseek-pref-clearIndex =
    .label = Clear Index
zotseek-pref-destructive = ⚠ Destructive
zotseek-pref-clearIndexDesc = Remove all embeddings from the database. You will need to re-index afterwards.
zotseek-pref-about = About
zotseek-pref-githubRepo =
    .value = GitHub Repository
zotseek-pref-modelLine = Active model · { $model }
zotseek-pref-avgLine = Avg: { $avg } chunks/paper
zotseek-pref-lastIndexedLine = Last indexed: { $date }
zotseek-pref-compacted = Database Compacted
zotseek-pref-compactionFailed = Compaction Failed
zotseek-pref-healthHeader = Database Health

## Search dialog

zotseek-search-search =
    .value = Search:
zotseek-search-placeholder =
    .placeholder = Enter your search query (auto-searches as you type)...
zotseek-search-historyClear = Clear search history
zotseek-search-historyCleared = Search history cleared
zotseek-search-addQuery =
    .label = +
    .tooltiptext = Add another query for AND/OR combination
zotseek-search-searchBtn =
    .label = Search
zotseek-search-and =
    .label = AND
zotseek-search-or =
    .label = OR
zotseek-search-using =
    .value = using
zotseek-search-minimum =
    .label = Minimum
zotseek-search-product =
    .label = Product
zotseek-search-average =
    .label = Average
zotseek-search-andDesc =
    .value = — results must match both queries
zotseek-search-query2 =
    .value = Query 2:
zotseek-search-query3 =
    .value = Query 3:
zotseek-search-query4 =
    .value = Query 4:
zotseek-search-enterQuery = Enter query { $n }...
zotseek-search-removeQuery =
    .label = ✕
    .tooltiptext = Remove this query
zotseek-search-mode =
    .value = Mode:
zotseek-search-modeHybrid =
    .label = 🔗 Hybrid (Recommended)
zotseek-search-modeSemantic =
    .label = 🧠 Semantic Only
zotseek-search-modeKeyword =
    .label = 🔤 Keyword Only
zotseek-search-modeDesc =
    .value = Match type: 🔗 both searches · 🧠 AI match · 🔤 keyword match
zotseek-search-results =
    .value = Results:
zotseek-search-bySection = By Section
zotseek-search-byLocation = By Location (individual passages)
zotseek-search-settings =
    .label = ⚙ Settings
    .tooltiptext = Open ZotSeek preferences
zotseek-search-openSelected =
    .label = Open Selected
zotseek-search-close =
    .label = Close
zotseek-search-initializing = Initializing search...
zotseek-search-hybrid = Hybrid
zotseek-search-semantic = Semantic
zotseek-search-keyword = Keyword
zotseek-search-loadingModel = Loading AI model (first time may take a moment)...
zotseek-search-finding = { $mode } search: Finding items...
zotseek-search-findingMulti = { $mode } search ({ $op }): Finding items...
zotseek-search-noItemsFound = No items found
zotseek-search-showInLibrary = Show in Library
zotseek-search-showItemsInLibrary = Show { $count } Items in Library
zotseek-search-addToCollection = Add to Collection
zotseek-search-noCollections = No collections
zotseek-search-moreCollections = ... and { $count } more
zotseek-search-foundItems = Found { $count } items
zotseek-search-foundItemsFromMatches = Found { $count } items (from { $matches } matches)
zotseek-search-foundItemsQuery = Found { $count } items ({ $query })
zotseek-search-searching = Searching...
zotseek-search-searchLabel = Search
zotseek-search-searchingMoment = Searching in a moment...
zotseek-search-retrying = The index changed. Retrying the search…
zotseek-search-indexBusy = The index is still updating. Please try again in a moment.
zotseek-search-failed = Search failed: { $error }
zotseek-search-noItemsMatchingAll = No items found matching all queries
zotseek-search-matchBoth = — results must match both queries
zotseek-search-matchAll = — results must match all queries
zotseek-search-matchAny = — results can match any query

## Results table columns

zotseek-column-match = Match
zotseek-column-title = Title
zotseek-column-authors = Authors
zotseek-column-year = Year
zotseek-column-location = Location
zotseek-column-section = Section

## Source labels

zotseek-source-abstract = Abstract
zotseek-source-fulltext = Full Text
zotseek-source-title = Title
zotseek-source-methods = Methods
zotseek-source-results = Results
zotseek-source-content = Content
zotseek-source-note = Note
zotseek-source-annotation = Annotation
zotseek-search-hybrid-menuitem =
    .label = 🔗 Hybrid (Recommended)
zotseek-search-semantic-menuitem =
    .label = 🧠 Semantic Only
zotseek-search-keyword-menuitem =
    .label = 🔤 Keyword Only

## Similar documents dialog

zotseek-similar-title =
    .title = Find Similar Documents
zotseek-similar-similarTo = Similar to:{ " " }
zotseek-similar-loading = Loading...
zotseek-similar-openSelected =
    .label = Open Selected
zotseek-similar-close =
    .label = Close
zotseek-similar-initFailed = Failed to initialize: { $error }
zotseek-similar-noSource = No source document selected
zotseek-similar-finding = Finding similar documents...
zotseek-similar-loadingModel = Loading AI model...
zotseek-similar-searching = Searching...
zotseek-similar-noResults = No similar documents found
zotseek-similar-found = Found { $count } similar documents
zotseek-similar-searchFailed = Search failed: { $error }

## Indexing progress

zotseek-indexing-title = ZotSeek Indexing
zotseek-indexing-clearTitle = Clearing ZotSeek Index
zotseek-indexing-clearConfirmTitle = Clear ZotSeek Index
zotseek-indexing-clearConfirmMsg = This will delete all stored embeddings. You will need to re-index your library.

    Continue?
zotseek-indexing-initStorage = Initializing storage...
zotseek-indexing-deletingAll = Deleting all embeddings...
zotseek-indexing-clearedSuccess = Index cleared successfully!
zotseek-indexing-clearedMsg = Index cleared successfully.

    You can now re-index your library.
zotseek-indexing-rebuildTitle = Rebuild ZotSeek Index
zotseek-indexing-rebuildConfirmTitle = Rebuild ZotSeek Index
zotseek-indexing-rebuildConfirmMsg = Rebuilding clears the ZotSeek index for every library and model. You will confirm which libraries to index next.

    Continue?
zotseek-indexing-rebuildScope = Clear the entire index and rebuild only eligible items in { $scope } with the active model? Stopping after the clear can leave a partial index.
zotseek-indexing-rebuildingTitle = Rebuilding ZotSeek Index
zotseek-indexing-clearingExisting = Clearing existing index...
zotseek-indexing-existingCleared = Existing index cleared
zotseek-indexing-loading = Loading...
zotseek-indexing-alreadyInProgress = Indexing already in progress...
zotseek-indexing-selectItems = Please select items to index.
zotseek-indexing-selectCollection = Please select a collection first.

    (Click on a collection in the left sidebar)
zotseek-indexing-emptyCollection = Collection "{ $name }" has no items to index.
zotseek-indexing-emptyCollections = The { $count } selected collections have no items to index.
zotseek-indexing-updateTitle = ZotSeek - Update Library Index
zotseek-indexing-updateConfirmMsg = ZotSeek will check the selected sources for each paper in { $scope }.
zotseek-indexing-scopeUser = your personal library
zotseek-indexing-scopeAll = all your libraries (personal + groups)

# Auto-resume prompt shown at startup when a previous bulk-index run was interrupted.
zotseek-resume-title = ZotSeek - Resume Indexing
zotseek-resume-message = Indexing was interrupted. Recheck { $count } items in { $scope } with these settings?
zotseek-resume-scopeLibrary = your libraries
zotseek-resume-scopeUserLibrary = your personal library
zotseek-resume-scopeCollection = the "{ $name }" collection
zotseek-resume-scopeCollections = { $count } selected collections
zotseek-resume-scopeNotes = indexed items that have notes

# "Add Note Text to Existing Items": re-indexes items that are ALREADY indexed so their
# note text is added. Update Library Index skips them, so without this the
# preference only ever applies to items indexed after it was switched on.
zotseek-notesBackfill-disabled = "Also index child notes" is turned off, so there is no note text to add.

    Turn it on in Settings → ZotSeek first, then run this again.
zotseek-notesBackfill-scanning = Looking for indexed items that have notes...
zotseek-notesBackfill-none = No indexed items have notes to add. Items that are not indexed yet already pick up their notes through Update Library Index.
zotseek-notesBackfill-title = ZotSeek - Add Note Text to Existing Items
zotseek-notesBackfill-confirmMsg = ZotSeek will recheck the selected sources for { $count } indexed items with notes. Unchanged passages can reuse their embeddings.

    Continue?

zotseek-repair-title = ZotSeek - Verify and Repair Index
zotseek-repair-incompleteScope = Only accessible items can be checked. Run repair again when the other items are available.
zotseek-repair-confirmMsg = ZotSeek will recheck the selected sources. Indexed items in scope · { $count }. It will reuse embeddings of identical passages and ask before removing excluded sources.

    This takes about { $hours ->
        [0] { $minutes } min
       *[other] { $hours } h
    }, longer on a slower computer. It runs in the background: you can keep working, pause or cancel it, or quit Zotero and continue at the next start. Continue?
zotseek-repair-selected = Selected indexed items only
zotseek-repair-entire = All accessible items in this index
zotseek-repair-noneSelected = This selection has no indexed items for the active model. Use Index Selected Items first.
zotseek-repair-model = Choose the mode for this repair with model { $model }. Your preferences will stay the same.
zotseek-repair-full = { zotseek-pref-fullPaper }
zotseek-repair-summary = { zotseek-pref-abstractOnly }
zotseek-repair-notes = Include child notes
zotseek-repair-notesOff = Child notes are disabled. Enable them in settings to repair their passages.
zotseek-repair-incomplete = Verification incomplete
zotseek-repair-excluded = Excluded by tag ({ $count }). Remove the exclusion tag to check these items.
zotseek-repair-pages = p. { $pages }
zotseek-repair-summaryRetry = Items to retry after resolving the issues below · { $retry }
zotseek-repair-detail-missing = Source unavailable. Restore the file and retry.
zotseek-repair-detail-unreadable = Read failed. Check the source in Zotero and retry.
zotseek-repair-detail-unverified = Text could not be verified. Restore the original or refresh its text cache and retry.
zotseek-repair-detail-unknown = Source or page count uncertain. Check the original and retry after Zotero finishes loading.
zotseek-repair-detail-history = No reliable record of previous coverage for this request.
zotseek-repair-detail-missingPassage = Missing passage restored.
zotseek-repair-detail-damagedPassage = Inconsistent text or link corrected.
zotseek-repair-detail-changed = Indexed content updated.
zotseek-repair-detail-invalidVector = Invalid stored vector. Retry after restoring the source.
zotseek-repair-detail-embedding = Embedding failed. Check the model and retry.
zotseek-repair-detail-limited = Passage limit reached. Raise the limit and repair again to include more text.
zotseek-repair-detail-removed = Source key no longer attached. Removed the corresponding passages.
zotseek-repair-detail-concurrent = Changed during verification. Run Update again.
zotseek-repair-detail-reduction = Removal needs confirmation. Review the scope and retry.
zotseek-repair-detail-retained = Refresh deferred. Previously verified passages kept where available.
zotseek-repair-detail-partial = Incomplete first pass. Kept the verified passages.
zotseek-indexing-source-summary = Bibliographic record
zotseek-indexing-source-attachment = Attachment
zotseek-repair-replaceIntent = Another repair is waiting to resume. Replace that request with this one? The previous repair will no longer be offered at startup.
zotseek-repair-detail-rebuiltVector = Replaced invalid stored vector.
zotseek-repair-none = Nothing is indexed with the current embedding model yet, so there is nothing to verify.
zotseek-repair-starting = Preparing the check...
zotseek-repair-checking = Checking item { $current } of { $total }
zotseek-repair-complete = Requested scope verified
zotseek-repair-summaryChecked = { $checked } { $checked ->
    [one] item
   *[other] items
} checked, { $repaired } repaired
zotseek-repair-summaryChunks = { $embedded } { $embedded ->
    [one] passage
   *[other] passages
} embedded, { $reused } reused
zotseek-repair-cancelled = Index check cancelled
zotseek-repair-modelChanged = The embedding model changed, so the check stopped. Run it again from the menu.
zotseek-repair-failed = Index check failed: { $error }
zotseek-repair-offer-title = ZotSeek - Check Your Index
zotseek-repair-offer-message = ZotSeek can recheck your current index for missing passages and broken links.

    It re-reads the { $count } items indexed with the current model and rewrites only the ones that need it. This takes about { $hours ->
        [0] { $minutes } min
       *[other] { $hours } h
    }, longer on a slower computer. It runs in the background: you can keep working, pause or cancel it, or quit Zotero and continue at the next start.

    You can also run it later from the ZotSeek menu: Verify and Repair Index.
zotseek-repair-offer-checkNow = Check Now
zotseek-repair-offer-later = Later
zotseek-repair-resumeMessage = A repair was interrupted. Check the same scope again now? Indexed items in scope · { $count }.

    Items already repaired are not rewritten.
zotseek-indexing-noItemsSelected = No items selected
zotseek-indexing-removedItems = Removed { $count } item(s) from the index across all models.
zotseek-indexing-notInIndex = Removed 0 items. None of the selected items were in the index.
zotseek-indexing-removeFailed = Failed to remove from index
zotseek-indexing-mode = Indexing mode: { $mode }
zotseek-indexing-checking = Checking for already-indexed items...
zotseek-indexing-skippedExcluded = Skipped { $count } excluded or unavailable items
zotseek-indexing-skippedIndexed = Skipped { $count } unchanged items
zotseek-indexing-nothingToIndex = No new passages to save.
zotseek-indexing-loadingModel = Loading AI model (Transformers.js)...
zotseek-indexing-modelLoaded = AI model loaded
zotseek-indexing-batchExtracting = Batch { $current }/{ $total }: Extracting text...
zotseek-indexing-batchEmbedding = Batch { $current }/{ $total }: Generating embeddings...
zotseek-indexing-batchEmbeddingChunks = Batch { $current }/{ $total }: Embedding chunks
zotseek-indexing-chunksFailed = ⚠ { $count } chunks skipped in: { $items }. These items will be retried on the next run.
zotseek-indexing-extractionFailed = ⚠ Items with incomplete reads · { $count } ({ $items })
zotseek-indexing-batchSaving = Batch { $current }/{ $total }: Saving checkpoint...
zotseek-indexing-checkpoint = Checkpoint { $current }/{ $total } · Successful items { $items } · Passages saved { $chunks }
zotseek-indexing-complete = Indexing Complete!
zotseek-indexing-completeNew = Items processed successfully during this operation · { $count }
zotseek-indexing-completeChunks = Passages saved during this operation · { $count }
zotseek-indexing-completeDuration = Duration: { $duration }
zotseek-indexing-completeNoContent = No usable content for { $count } item(s).
zotseek-indexing-retainedPdfs = Could not read the entire PDF for { $count } item(s). Previous index entries kept. Check the debug log and retry.
zotseek-indexing-retainedSnapshots = Web snapshots unavailable for { $count } item(s). Previous text kept. Run Update again when the files are available.
zotseek-indexing-completeUnchanged = Items whose requested content is unchanged · { $count }
zotseek-indexing-completeFailed = Items with incomplete reads · { $count }. See the debug log for details.
zotseek-indexing-completeTruncated = Partial content for { $count } item(s). To include more passages, raise Max chunks per paper and run Verify and Repair Index.
zotseek-indexing-completeWarnings = Indexing finished with warnings. Review the details below.
zotseek-indexing-completeSuccess = Indexing completed successfully!
zotseek-indexing-cancelled = Indexing cancelled
zotseek-indexing-failed = Indexing failed: { $error }
zotseek-indexing-progressTitle = ZotSeek
zotseek-indexing-autoResult = { $indexed } indexed, { $partial } partial, { $unchanged } unchanged, { $skipped } skipped, { $failed } failed.
zotseek-indexing-autoInterrupted = { $indexed } indexed and { $partial } partially indexed before the error.
zotseek-indexing-progressItem = Indexing: { $title }
zotseek-indexing-progressLoadingModel = Loading model...
zotseek-indexing-allExcluded = No eligible items to index.
zotseek-indexing-extracting = Extracting...
zotseek-indexing-noContent = ✗ No content found
zotseek-indexing-alreadyUpToDate = ✓ Already up to date
zotseek-indexing-embedding = Embedding { $current }/{ $total }...
zotseek-indexing-saving = Saving...
zotseek-indexing-chunksIndexed = ✓ { $count } chunks indexed
zotseek-indexing-chunksIndexedWithFailed = ⚠ { $count } chunks indexed ({ $failed } failed)

## Export to Collection (issue #28)

# Keys referenced via data-l10n-id on XUL elements use the .attr = value form
# so Fluent sets the named attribute instead of wiping the element's children.
# Keys consumed via formatValueSync / getString() from JS stay as plain key = text.

zotseek-export-saveAsCollection =
    .label = Save Results as Collection
zotseek-export-addToCollectionNew =
    .label = New collection...
zotseek-export-dialogTitle =
    .title = Save Results as Collection
zotseek-export-nameLabel =
    .value = Collection name:
zotseek-export-libraryLabel =
    .value = Library:
zotseek-export-ok =
    .label = Save
zotseek-export-cancel =
    .label = Cancel
zotseek-export-itemcountSimple = { $count } items → { $destination }
zotseek-export-itemcountFiltered = { $kept } of { $total } items → { $destination } ({ $reasons })
zotseek-export-reasonOtherLibrary = { $count } in other libraries
zotseek-export-reasonDeleted = { $count } deleted
zotseek-export-itemcountEmpty = No items to add.
zotseek-export-statusExported = Added { $count } items to "{ $name }".
zotseek-export-statusExportedSkipped = Added { $count } items to "{ $name }", { $skipped } skipped.
zotseek-export-statusFailed = Failed to save results as collection.

## Preference group headers

zotseek-prefs-group-status = Status
zotseek-prefs-group-models = Models
zotseek-prefs-group-indexing = Indexing
zotseek-prefs-group-search = Search
zotseek-prefs-group-maintenance = Integrations & Maintenance
zotseek-prefs-exclusions = Exclusions

## Model section headers (fallbacks existed in XHTML only; adds the missing ftl entries)

zotseek-pref-embeddingModelTitle = Embedding Model
zotseek-pref-manageModelsTitle = Manage downloaded models

# Indexing and repair window
zotseek-progress-pause = Pause
zotseek-progress-resume = Resume
zotseek-progress-cancel = Cancel
zotseek-progress-close = Close
zotseek-progress-paused = Paused
zotseek-progress-eta = Time left
zotseek-progress-starting = Starting…

## Model and server controls

zotseek-server-title = Local inference server
zotseek-server-intro = Use an embedding model served by LM Studio, Ollama, llama.cpp or vLLM on this computer through an OpenAI-compatible API. Only local connections are allowed.
zotseek-server-url =
    .value = Server URL
zotseek-server-test =
    .label = Test connection
zotseek-server-secret = API key (optional)
zotseek-server-model =
    .value = Model
zotseek-server-add =
    .label = Add model
zotseek-server-queryPrefix = Query prefix
zotseek-server-docPrefix = Document prefix
zotseek-server-prefixHint = Known model families such as Nomic and E5 fill these automatically. Otherwise leave them empty unless the model card recommends a prefix.
zotseek-server-connecting = Connecting…
zotseek-server-available = Connected. Choose a model to test ({ $count } available).
zotseek-server-empty = Connected. Load a model on the server first.
zotseek-server-choose = Choose a model…
zotseek-server-auth = HTTP { $status }. Check the API key and test the connection again.
zotseek-server-testing = Testing { $name }…
zotseek-server-noVector = { $name } returned no embedding.
zotseek-server-tested = { $name } ({ $dims } dimensions). Check the prefixes and choose Add model.
zotseek-server-chat = This looks like a chat model. Search quality may be poor.
zotseek-server-added = Model added. Select it in the Embedding Model menu.
zotseek-action-error = Operation failed — { $error }
zotseek-model-download = Download model
zotseek-model-downloadPrompt = Download { $model } from huggingface.co (about { $size } MB)? No library data is sent.
zotseek-model-downloadStart = Downloading { $model }…
zotseek-model-downloadFile = Downloading { $model }, file { $done } of { $total }
zotseek-model-fill = Complete the model
zotseek-model-fillPrompt = Index eligible items already known to the local index ({ $count }) with this model?
zotseek-model-startFailed = Could not start indexing. Reopen Settings and try again.
zotseek-model-bundled = Bundled
zotseek-model-downloaded = Downloaded
zotseek-model-downloadSize = Download · { $size } MB
zotseek-model-multilingual = Multilingual
zotseek-model-coverage = Only items already in the local index are eligible. Update the library to include new items.
zotseek-model-noWork = No eligible items to complete for this model.
zotseek-model-busy = Indexing in the background…
zotseek-model-left = Complete the model ({ $count })
zotseek-model-stats = Items · { $items } / passages · { $chunks } / { $mb } MB
zotseek-model-remove = Remove
zotseek-model-removeTitle = Remove model
zotseek-model-keepBuiltIn = The bundled model cannot be removed.
zotseek-model-keepActive = Switch to another model before removing this one.
zotseek-model-removeServer = Remove { $model } and its indexed vectors from ZotSeek? The server is unaffected.
zotseek-model-removeLocal = Remove the files and indexed vectors for { $model }?
zotseek-model-removeHint = Removing a downloaded model also deletes its vectors. The bundled and active models are protected.
zotseek-model-active = Active
zotseek-model-server = Server · { $url }
zotseek-model-lookup = Looking up items…
zotseek-indexing-clearFailed = Could not clear the index — { $error }
zotseek-indexing-missing = Item not indexed
zotseek-indexing-offer = Index “{ $title }” now?
zotseek-indexing-batchItem = Batch { $current }/{ $total } — { $title }
zotseek-indexing-compacted = Compacted from { $before } MiB to { $after } MiB. Saved { $saved } MiB.
zotseek-search-andOperator = AND
zotseek-search-orOperator = OR
zotseek-search-notLocal = Item is not in your local Zotero library.
zotseek-search-selectedCount = Items selected in the library — { $count }
zotseek-search-missingCount = Missing from the local library — { $count }
zotseek-search-openFailed = Could not open this item in Zotero.
zotseek-search-dialogFailed = Could not open the search dialog.
zotseek-search-addFailed = Could not add items to the collection.
zotseek-export-results = ZotSeek results
zotseek-export-similarResults = ZotSeek similar results
zotseek-export-similarTitle = ZotSeek results similar to “{ $title }”
zotseek-server-failed = Connection failed

zotseek-indexing-source-html = HTML snapshots
zotseek-indexing-source-pdf = PDFs
zotseek-indexing-source-note = child notes
zotseek-indexing-reduceConfirm = Remove passages from these sources for the selected items and model? { $sources }. Zotero files and other models are unaffected.
zotseek-indexing-reductionDeferred = { $count } items need confirmation before removing passages. Run Update to review.
zotseek-indexing-repairScope = Use { $mode } for model { $model }. Include child notes? { $notes }
