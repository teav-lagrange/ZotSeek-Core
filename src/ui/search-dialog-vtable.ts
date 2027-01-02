import { nativeLog } from '../utils/logger';
/**
 * ZotSeek Search Dialog with VirtualizedTable
 *
 * This dialog provides a native Zotero-style interface for semantic search
 * using the VirtualizedTableHelper from zotero-plugin-toolkit.
 */

import { getIndexingMode } from '../core/index-settings';
import { SearchResultsTable } from './results-table';
import { captureResultAccess, watchResultAccess } from './result-access';
import type { SearchResult } from '../core/search-engine';
import type { QueryOptions, SearchAPI } from '../core/search-service';
import type { HybridSearchResult, SearchMode } from '../core/hybrid-search';
import { ZoteroAPI } from '../utils/zotero-api';
import { Logger } from '../utils/logger';
import { getZotero } from '../utils/zotero-helper';
import { getString } from '../utils/locale';
import {
  addItemsToCollection as sharedAddItemsToCollection,
  populateCollectionMenu as sharedPopulateCollectionMenu,
  exportItemsToNewCollection,
} from './collection-export';
import { clearSearchHistory, loadSearchHistory, recordSearchQuery } from '../core/search-history';

declare const Zotero: any;

const XUL_NS = 'http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul';

/**
 * Shorten a past query for a menu label, keeping the full text as a tooltip.
 *
 * Queries here are sentences, not keywords, so without this the menu grows as
 * wide as the longest thing the user ever searched for.
 */
function truncateQueryLabel(query: string, maxLength: number = 70): string {
  const oneLine = query.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLength ? oneLine.substring(0, maxLength - 1) + '…' : oneLine;
}

/**
 * Show the recent-query dropdown anchored under the query field.
 *
 * A XUL menupopup rather than an HTML <datalist>: the popup is the idiom this
 * dialog already uses (the results context menu and every menulist), it
 * inherits Zotero's native styling and keyboard handling, and it has room for
 * the "Clear search history" entry that a datalist gives nowhere to put.
 *
 * A no-op when there is no history to show: this is summoned by a gesture on
 * an empty field, not an explicit request for an answer, so an empty list is
 * silence rather than a disabled placeholder entry.
 *
 * Built fresh on every open so it can never show a stale list, and cleaned up
 * on popuphidden. Module-level rather than a class method: it needs no `this`,
 * which is the reliable shape under this project's esbuild IIFE bundle.
 */
function openSearchHistoryMenu(options: {
  doc: Document;
  anchor: Element;
  history: string[];
  onPick: (query: string) => void;
  onClear: () => void;
}): void {
  const { doc, anchor, history, onPick, onClear } = options;
  if (history.length === 0) return;

  const popup = doc.createElementNS(XUL_NS, 'menupopup');
  popup.id = 'zotseek-history-menu';

  for (const query of history) {
    const item = doc.createElementNS(XUL_NS, 'menuitem');
    item.setAttribute('label', truncateQueryLabel(query));
    item.setAttribute('tooltiptext', query);
    item.addEventListener('command', () => onPick(query));
    popup.appendChild(item);
  }

  popup.appendChild(doc.createElementNS(XUL_NS, 'menuseparator'));

  const clear = doc.createElementNS(XUL_NS, 'menuitem');
  clear.setAttribute('label', getString('search-historyClear'));
  clear.addEventListener('command', () => onClear());
  popup.appendChild(clear);

  popup.addEventListener('popuphidden', () => popup.remove());
  doc.documentElement.appendChild(popup);
  (popup as any).openPopup(anchor, 'after_start', 0, 0, false, false);
}

/** Whether the recent-searches popup is currently open. */
function isSearchHistoryMenuOpen(doc: Document): boolean {
  return !!doc.getElementById('zotseek-history-menu');
}

/**
 * Close the recent-searches popup if it is open.
 *
 * The popup is anchored on the query field but does not take focus away from
 * it, so typing a character does not close it on its own: only an outside
 * click or Escape does that natively. A keystroke means the user is now
 * editing a query, so this is called on every `input` on that field.
 */
function closeSearchHistoryMenu(doc: Document): void {
  const menu = doc.getElementById('zotseek-history-menu') as any;
  menu?.hidePopup?.();
}

interface DialogQuery {
  queries: string[];
  mainQuery: string;
  options: QueryOptions;
  key: string;
}

export class ZotSeekDialogVTable {
  private logger: Logger;
  private zoteroAPI: ZoteroAPI;
  private resultsTable: SearchResultsTable | null = null;
  private window: Window | null = null;

  // Raw results from search (all individual paragraph matches)
  private rawResults: HybridSearchResult[] = [];
  // Currently displayed results (may be aggregated in section mode)
  private displayedResults: HybridSearchResult[] = [];
  private canReuseResults?: () => boolean;
  private stopWatching?: () => void;

  // One running search and at most one replacement. A new edit invalidates
  // the old request immediately, even during the replacement's typing delay.
  private latest?: DialogQuery;
  private pending?: DialogQuery;
  private running?: Promise<void>;
  private activeSearch?: AbortController;
  private searchTimeout: number | null = null;
  private readonly autoSearchDelay = 500;
  private readonly minQueryLength = 3;

  private searchMode: SearchMode = 'hybrid';

  // Results granularity: 'section' shows aggregated by section, 'location' shows individual passages
  private granularity: 'section' | 'location' = 'section';

  // Indexing mode: 'abstract' or 'full' - affects whether granularity toggle is shown
  private indexingMode: 'abstract' | 'full' = 'abstract';

  // Item ID to exclude from results (e.g., the paper being read when using "Find Related Papers")
  private excludeItemId: number | undefined = undefined;

  // Multi-query state
  private queryCount: number = 1;  // Number of active query fields
  private combineOperator: 'and' | 'or' = 'and';
  private andFormula: 'min' | 'product' | 'average' = 'min';  // AND combination formula
  private maxQueries: number = 4;  // Support up to 4 queries

  constructor() {
    this.logger = new Logger('ZotSeekDialogVTable');
    this.zoteroAPI = new ZoteroAPI();

    // Load preferences
    this.loadPreferences();
  }
  
  /**
   * Load hybrid search preferences from Zotero prefs
   */
  private loadPreferences(): void {
    try {
      const Z = getZotero();
      if (Z && Z.Prefs) {
        const mode = Z.Prefs.get('extensions.zotero.zotseek.hybridSearch.mode', true);
        if (mode === 'hybrid' || mode === 'semantic' || mode === 'keyword') {
          this.searchMode = mode;
        }

        this.indexingMode = getIndexingMode(Z);
      }
    } catch (e) {
      this.logger.warn('Failed to load preferences, using defaults:', e);
    }
  }

  /**
   * Initialize the dialog (called from XHTML onload)
   */
  async init(win: Window): Promise<void> {
    this.window = win;
    const doc = win.document;

    // Register FTL for localization
    (win as any).MozXULElement?.insertFTLIfNeeded('zotseek.ftl');

    // Reload preferences each time dialog opens (in case they changed)
    this.loadPreferences();

    try {
      // Initialize results table
      this.resultsTable = new SearchResultsTable({
        containerId: 'zotseek-results-container',
        onSelectionChange: (indices) => this.onSelectionChange(indices),
        onActivate: (index) => this.onActivate(index),
        onContextMenu: (event, indices) => this.showContextMenu(event, indices),
      });

      await this.resultsTable.init(win);
      if (this.window !== win || win.closed) return;
      this.stopWatching = watchResultAccess(win, () => this.checkAccess());

      // Bind event handlers
      const searchBtn = doc.getElementById('zotseek-btn');
      const query1Input = doc.getElementById('zotseek-query-1') as HTMLInputElement;
      const openBtn = doc.getElementById('zotseek-open-btn');
      const closeBtn = doc.getElementById('zotseek-close-btn');

      searchBtn?.addEventListener('click', () => this.performSearch());

      for (let i = 1; i <= this.maxQueries; i++) {
        const input = doc.getElementById('zotseek-query-' + i) as HTMLInputElement;
        input?.addEventListener('input', () => {
          if (i === 1) {
            closeSearchHistoryMenu(doc);
            this.excludeItemId = undefined;
          }
          this.performSearch(this.autoSearchDelay);
        });
        input?.addEventListener('keypress', e => {
          if (e.key === 'Enter') this.performSearch();
        });
        if (i > 1) {
          doc.getElementById('zotseek-remove-query-' + i + '-btn')
            ?.addEventListener('click', () => this.removeQueryField(i));
        }
      }

      // Recent searches dropdown, summoned from the query field itself.
      //
      // Only a deliberate gesture on an EMPTY field opens it: a click, or the
      // Down arrow. Never plain focus, including the programmatic focus this
      // dialog gives the field on open below (that dispatches a `focus`
      // event, not `click`, so it never reaches this handler) — opening on
      // every focus would throw the history at the user each time the dialog
      // opens. A field with text in it means the user is editing a query and
      // the results underneath matter more than a list of past ones.
      const openHistoryFromQueryField = (): void => {
        if (query1Input.value.trim() !== '') return;
        if (isSearchHistoryMenuOpen(doc)) return;
        openSearchHistoryMenu({
          doc,
          anchor: query1Input,
          history: loadSearchHistory(),
          onPick: (query) => {
            this.excludeItemId = undefined;
            query1Input.value = query;
            query1Input.focus();
            query1Input.setSelectionRange(query.length, query.length);
            this.performSearch();
          },
          onClear: () => {
            clearSearchHistory();
            this.setStatus(getString('search-historyCleared'));
          },
        });
      };
      query1Input?.addEventListener('click', () => openHistoryFromQueryField());
      query1Input?.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === 'ArrowDown') {
          openHistoryFromQueryField();
        }
      });
      // Multi-query UI handlers
      const addQueryBtn = doc.getElementById('zotseek-add-query-btn');
      addQueryBtn?.addEventListener('click', () => this.addQueryField());

      // Combine operator dropdown
      const operatorSelect = doc.getElementById('query-combine-operator');
      operatorSelect?.addEventListener('command', (e) => {
        this.setCombineOperator((e.target as HTMLSelectElement).value as 'and' | 'or');
      });

      // AND formula dropdown (only relevant when AND is selected)
      const formulaSelect = doc.getElementById('query-and-formula');
      formulaSelect?.addEventListener('command', (e) => {
        this.andFormula = (e.target as any).value as 'min' | 'product' | 'average';
        // Re-search if we have multiple queries with AND
        if (this.combineOperator === 'and' && this.getActiveQueries().length > 1) {
          this.performSearch();
        }
      });

      openBtn?.addEventListener('click', () => this.openSelected());
      const saveCollectionBtn = doc.getElementById('zotseek-save-collection-btn');
      saveCollectionBtn?.addEventListener('command', () => this.saveAllResultsAsCollection());
      closeBtn?.addEventListener('click', () => this.close());

      // Settings button - opens ZotSeek preferences
      const settingsBtn = doc.getElementById('zotseek-settings-btn');
      settingsBtn?.addEventListener('click', () => this.openSettings());

      // Add keyboard shortcuts
      win.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          this.close();
        }
      });
      
      // Initialize search mode dropdown
      const modeSelect = doc.getElementById('search-mode-select') as HTMLSelectElement;
      if (modeSelect) {
        // Set current value from preference
        modeSelect.value = this.searchMode;
        
        // Handle mode changes
        modeSelect.addEventListener('command', (e) => {
          const newMode = (e.target as HTMLSelectElement).value as SearchMode;
          this.setSearchMode(newMode);
        });
        
        // Also handle 'change' event for HTML select elements
        modeSelect.addEventListener('change', (e) => {
          const newMode = (e.target as HTMLSelectElement).value as SearchMode;
          this.setSearchMode(newMode);
        });
      }
      
      // Initialize granularity radio buttons
      // Only show granularity toggle when indexing mode is "full" (has page/paragraph data)
      const granularityRow = doc.getElementById('granularity-row');
      const sectionRadio = doc.getElementById('granularity-section') as HTMLInputElement;
      const locationRadio = doc.getElementById('granularity-location') as HTMLInputElement;

      if (granularityRow) {
        // Always show granularity toggle - it will just show "—" for location if no page data
        // This lets users see the option exists and understand why results might differ
        (granularityRow as HTMLElement).style.display = '';
        this.logger.info(`Granularity row shown (indexingMode="${this.indexingMode}")`);
      } else {
        this.logger.warn('granularity-row element not found!');
      }

      if (sectionRadio && locationRadio) {
        // Set initial state
        sectionRadio.checked = this.granularity === 'section';
        locationRadio.checked = this.granularity === 'location';

        // Handle changes
        sectionRadio.addEventListener('change', () => {
          if (sectionRadio.checked) {
            this.setGranularity('section');
          }
        });

        locationRadio.addEventListener('change', () => {
          if (locationRadio.checked) {
            this.setGranularity('location');
          }
        });
      }

      // Expose dialog methods globally for XUL command attribute and external callers
      (win as any).searchDialogVTable = {
        setSearchMode: (mode: SearchMode) => this.setSearchMode(mode),
        getSearchMode: () => this.getSearchMode(),
        setGranularity: (g: 'section' | 'location') => this.setGranularity(g),
        getGranularity: () => this.granularity,
        performSearch: () => this.performSearch(),
        checkAccess: () => this.checkAccess(),
        searchSelection: (text: string, id?: number) => this.searchSelection(text, id),
        addQueryField: () => this.addQueryField(),  // For adding another query
        removeQueryField: (index?: number) => this.removeQueryField(index),  // For removing a query
        setCombineOperator: (op: 'and' | 'or') => this.setCombineOperator(op),
      };

      // Focus the input
      query1Input?.focus();

      const args = (win as any).arguments?.[0];
      if (args?.initialQuery) this.searchSelection(args.initialQuery, args.excludeItemId);

      this.logger.info(`Search dialog initialized (mode: ${this.searchMode})`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : '';
      this.logger.error('Failed to initialize dialog:', errorMessage);
      this.logger.error('Stack trace:', errorStack);
      this.setStatus(getString('similar-initFailed', { error: errorMessage }));
    }
  }

  /** A selection starts a single search, just as it would in a new window. */
  private searchSelection(text: string, excludeItemId?: number): Promise<void> {
    const doc = this.window!.document;
    closeSearchHistoryMenu(doc);
    const input = doc.getElementById('zotseek-query-1') as HTMLInputElement;
    input.value = text;
    this.excludeItemId = excludeItemId;
    for (let i = 2; i <= this.queryCount; i++) {
      (doc.getElementById('zotseek-query-' + i) as HTMLInputElement).value = '';
    }
    this.queryCount = 1;
    this.updateQueryFieldsVisibility();
    return this.performSearch();
  }

  private cancelDelay(): void {
    if (this.searchTimeout !== null) this.window?.clearTimeout(this.searchTimeout);
    this.searchTimeout = null;
  }

  private setSearching(busy: boolean): void {
    const button = this.window?.document.getElementById('zotseek-btn') as HTMLButtonElement;
    if (button) {
      button.disabled = busy;
      button.textContent = getString(busy ? 'search-searching' : 'search-searchLabel');
    }
  }

  private clearResults(): void {
    const hadRows = this.displayedResults.length > 0;
    this.canReuseResults = undefined;
    this.rawResults = [];
    this.displayedResults = [];
    this.setOpenButtonEnabled(false);
    this.setSaveCollectionButtonEnabled(false);
    if (hadRows) {
      this.resultsTable?.setQueryTerms([]);
      void this.resultsTable?.clear().catch(error => this.logger.error('Failed to clear results', error));
    }
  }

  /** Discard the whole stale ranking. The next search refills the top K. */
  private checkAccess(): boolean {
    if (!this.canReuseResults || this.canReuseResults()) return true;
    this.latest = undefined;
    this.clearResults();
    this.setSearching(false);
    this.setStatus(getString('search-notLocal'));
    return false;
  }

  /** All entry points take the same snapshot. Only typing waits for a pause. */
  private async performSearch(delay = 0): Promise<void> {
    const win = this.window;
    if (!win || win.closed) return;
    const queries = this.getActiveQueries();
    const first = (win.document.getElementById('zotseek-query-1') as HTMLInputElement).value.trim();
    const mainQuery = first.length >= this.minQueryLength ? first : '';
    const options: QueryOptions = {
      mode: this.searchMode,
      returnAllChunks: this.granularity === 'location',
      operator: this.combineOperator,
      andFormula: this.andFormula,
      excludeItemId: this.excludeItemId,
    };
    const revision = getZotero()?.ZotSeek?.api?.searchRevision();
    const key = JSON.stringify([queries, mainQuery, options, revision]);
    // A group can finish loading without an index revision. Coalesce only
    // in-flight work so an explicit repeat always searches the live scope.
    if (this.latest?.key === key && this.searchTimeout === null &&
        this.running && this.checkAccess()) return this.running;

    this.cancelDelay();
    this.pending = undefined;
    this.latest = undefined;
    this.activeSearch?.abort();
    this.clearResults();
    this.setSearching(false);
    if (!queries.length) {
      this.setStatus('');
      return;
    }

    const request = { queries, mainQuery, options, key };
    this.latest = request;
    const submit = () => {
      if (!this.isCurrent(request)) return;
      this.searchTimeout = null;
      this.pending = request;
      this.setSearching(true);
      return this.running ??= this.drainSearches();
    };
    this.setStatus(getString('search-searchingMoment'));
    if (!delay) return submit();
    this.searchTimeout = win.setTimeout(submit, delay);
  }

  private isCurrent(request: DialogQuery): boolean {
    return this.latest === request && !!this.window && !this.window.closed;
  }

  private async drainSearches(): Promise<void> {
    try {
      while (this.pending) {
        const request = this.pending;
        this.pending = undefined;
        await this.runSearch(request);
      }
    } finally {
      this.running = undefined;
    }
  }

  private async runSearch(request: DialogQuery): Promise<void> {
    const { queries, mainQuery, options } = request;
    const controller = new AbortController();
    this.activeSearch = controller;
    try {
      const modeLabel = options.mode === 'hybrid' ? getString('search-hybrid') :
                        options.mode === 'semantic' ? getString('search-semantic') : getString('search-keyword');
      this.setStatus(queries.length === 1
        ? getString('search-finding', { mode: modeLabel })
        : getString('search-findingMulti', { mode: modeLabel, op: getString(this.combineOperator === 'and' ? 'search-andOperator' : 'search-orOperator') }));

      const api: SearchAPI = getZotero().ZotSeek.api;
      const { raw, results } = await api.searchQueries(queries, {
        ...options,
        signal: controller.signal,
        onRetry: () => {
          if (this.activeSearch === controller && this.isCurrent(request)) {
            this.setStatus(getString('search-retrying'));
          }
        },
      });
      if (!this.isCurrent(request)) return;
      this.rawResults = raw;
      this.displayedResults = results;
      this.canReuseResults = captureResultAccess(raw);
      if (!this.checkAccess()) return;
      this.resultsTable?.setQueryTerms(options.mode === 'semantic'
        ? [] : queries.flatMap(q => q.split(/\s+/)).filter(Boolean));
      await this.resultsTable?.setHybridResults(results);
      if (!this.isCurrent(request) || !this.checkAccess()) return;

      if (mainQuery) recordSearchQuery(mainQuery);
      this.setSaveCollectionButtonEnabled(results.length > 0);
      this.setStatus(queries.length === 1
        ? this.buildStatusMessage() : this.buildMultiQueryStatusMessage(queries));
    } catch (error) {
      if (!this.isCurrent(request)) return;
      this.clearResults();
      if ((error as Error)?.name === 'SearchBusyError') {
        this.setStatus(getString('search-indexBusy'));
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus(getString('search-failed', { error: message }));
      this.logger.error('Search failed:', error);
    } finally {
      this.activeSearch = undefined;
      if (this.isCurrent(request)) this.setSearching(false);
    }
  }

  /**
   * Build status message with search result summary
   */
  private buildStatusMessage(): string {
    if (this.displayedResults.length === 0) {
      return getString('search-noItemsFound');
    }

    // Count results by source
    let bothCount = 0;
    let semanticOnlyCount = 0;
    let keywordOnlyCount = 0;

    for (const r of this.displayedResults) {
      if (r.source === 'both') bothCount++;
      else if (r.source === 'semantic') semanticOnlyCount++;
      else if (r.source === 'keyword') keywordOnlyCount++;
    }

    // Build status with granularity info
    let statusParts: string[] = [];

    if (this.granularity === 'section' && this.rawResults.length !== this.displayedResults.length) {
      statusParts.push(getString('search-foundItemsFromMatches', { count: this.displayedResults.length, matches: this.rawResults.length }));
    } else {
      statusParts.push(getString('search-foundItems', { count: this.displayedResults.length }));
    }

    if (this.searchMode === 'hybrid' && bothCount > 0) {
      statusParts.push(`(🔗 ${bothCount} · 🧠 ${semanticOnlyCount} · 🔤 ${keywordOnlyCount})`);
    }

    return statusParts.join(' ');
  }

  /**
   * Set the search mode
   */
  setSearchMode(mode: SearchMode): void {
    this.searchMode = mode;
    this.logger.info(`Search mode changed to: ${mode}`);

    // Save preference
    try {
      const Z = getZotero();
      if (Z && Z.Prefs) {
        Z.Prefs.set('extensions.zotero.zotseek.hybridSearch.mode', mode, true);
      }
    } catch (e) {
      this.logger.warn('Failed to save search mode preference:', e);
    }

    this.performSearch();
  }

  /**
   * Get current search mode
   */
  getSearchMode(): SearchMode {
    return this.searchMode;
  }

  /**
   * Set the results granularity
   */
  async setGranularity(granularity: 'section' | 'location'): Promise<void> {
    this.granularity = granularity;
    this.resultsTable?.setGranularity(granularity);
    await this.performSearch();
  }

  private setCombineOperator(op: 'and' | 'or'): void {
    this.combineOperator = op;
    const select = this.window?.document.getElementById('query-combine-operator') as HTMLSelectElement;
    if (select) select.value = op;
    this.updateOperatorHint();
    this.updateFormulaVisibility();
    if (this.getActiveQueries().length > 1) this.performSearch();
  }

  /**
   * Read the visible fields that meet the minimum length after trimming.
   */
  private getActiveQueries(): string[] {
    const queries: string[] = [];
    const doc = this.window?.document;
    if (!doc) return queries;

    for (let i = 1; i <= this.queryCount; i++) {
      const input = doc.getElementById(`zotseek-query-${i}`) as HTMLInputElement;
      const value = input?.value?.trim() || '';
      if (value.length >= this.minQueryLength) {
        queries.push(value);
      }
    }

    return queries;
  }

  /**
   * Add another query field (up to maxQueries)
   */
  private addQueryField(): void {
    if (this.queryCount >= this.maxQueries) return;

    this.queryCount++;
    this.updateQueryFieldsVisibility();

    // Focus the new field
    const newInput = this.window?.document.getElementById(`zotseek-query-${this.queryCount}`) as HTMLInputElement;
    newInput?.focus();

    this.logger.info(`Added query field ${this.queryCount}`);
  }

  /**
   * Remove a query field by index (2, 3, or 4)
   * Shifts values from higher queries down to fill the gap
   */
  private removeQueryField(index?: number): void {
    if (this.queryCount <= 1) return;

    const doc = this.window?.document;
    if (!doc) return;

    // If no index specified, remove the last query
    const targetIndex = index ?? this.queryCount;

    // Shift values from queries above this one down
    // e.g., if removing query 2 of 4: query3→query2, query4→query3
    for (let i = targetIndex; i < this.queryCount; i++) {
      const currentInput = doc.getElementById(`zotseek-query-${i}`) as HTMLInputElement;
      const nextInput = doc.getElementById(`zotseek-query-${i + 1}`) as HTMLInputElement;
      if (currentInput && nextInput) {
        currentInput.value = nextInput.value;
      }
    }

    // Clear the last query field (which is now either removed or duplicated)
    const lastInput = doc.getElementById(`zotseek-query-${this.queryCount}`) as HTMLInputElement;
    if (lastInput) {
      lastInput.value = '';
    }

    this.queryCount--;
    this.updateQueryFieldsVisibility();

    // Re-search with remaining queries
    this.performSearch();

    this.logger.info(`Removed query field ${targetIndex}, now have ${this.queryCount} queries`);
  }

  /**
   * Update visibility of query fields based on queryCount
   */
  private updateQueryFieldsVisibility(): void {
    const doc = this.window?.document;
    if (!doc) return;

    const hasMultipleQueries = this.queryCount > 1;

    // Show/hide operator row
    const operatorRow = doc.getElementById('query-operator-row') as HTMLElement;
    if (operatorRow) {
      operatorRow.style.display = hasMultipleQueries ? '' : 'none';
    }

    // Show/hide query rows 2-4 based on queryCount
    for (let i = 2; i <= this.maxQueries; i++) {
      const queryRow = doc.getElementById(`query-row-${i}`) as HTMLElement;
      if (queryRow) {
        queryRow.style.display = i <= this.queryCount ? '' : 'none';
      }
    }

    // Hide add button if max queries reached
    const addBtn = doc.getElementById('zotseek-add-query-btn') as HTMLElement;
    if (addBtn) {
      addBtn.style.display = this.queryCount >= this.maxQueries ? 'none' : '';
    }

    // Update operator hint text
    this.updateOperatorHint();

    // Update formula visibility based on operator
    this.updateFormulaVisibility();
  }

  /**
   * Update the operator hint text based on current selection and query count
   */
  private updateOperatorHint(): void {
    const doc = this.window?.document;
    if (!doc) return;

    const hintLabel = doc.getElementById('query-operator-hint');
    if (hintLabel) {
      const text = this.combineOperator === 'and'
        ? getString(this.queryCount > 2 ? 'search-matchAll' : 'search-matchBoth')
        : getString('search-matchAny');
      // XUL labels use 'value' attribute - clear both to ensure clean update
      hintLabel.textContent = '';
      hintLabel.setAttribute('value', text);
    }
  }

  /**
   * Show/hide the AND formula selector based on operator
   */
  private updateFormulaVisibility(): void {
    const doc = this.window?.document;
    if (!doc) return;

    const formulaContainer = doc.getElementById('query-formula-container');
    if (formulaContainer) {
      (formulaContainer as HTMLElement).style.display =
        this.combineOperator === 'and' ? '' : 'none';
    }
  }

  /**
   * Build status message for multi-query search
   */
  private buildMultiQueryStatusMessage(queries: string[]): string {
    if (this.displayedResults.length === 0) {
      if (this.combineOperator === 'and') {
        return getString('search-noItemsMatchingAll');
      }
      return getString('search-noItemsFound');
    }

    const opLabel = this.combineOperator.toUpperCase();
    const truncatedQueries = queries.map(q =>
      q.length > 20 ? q.substring(0, 20) + '...' : q
    );

    // Build query expression with formula indicator for AND
    let queryExpr = truncatedQueries.join(` ${opLabel} `);
    if (this.combineOperator === 'and') {
      const formulaLabels: Record<string, string> = {
        min: 'min',
        product: 'prod',
        average: 'avg'
      };
      queryExpr += ` [${formulaLabels[this.andFormula]}]`;
    }

    let msg = getString('search-foundItemsQuery', { count: this.displayedResults.length, query: queryExpr });

    // Add source breakdown for hybrid mode
    if (this.searchMode === 'hybrid') {
      let bothCount = 0, semanticCount = 0, keywordCount = 0;
      for (const r of this.displayedResults) {
        if (r.source === 'both') bothCount++;
        else if (r.source === 'semantic') semanticCount++;
        else keywordCount++;
      }
      if (bothCount > 0) {
        msg += ` (🔗 ${bothCount} · 🧠 ${semanticCount} · 🔤 ${keywordCount})`;
      }
    }

    return msg;
  }

  /**
   * Handle selection change in table
   */
  private onSelectionChange(indices: number[]): void {
    this.setOpenButtonEnabled(indices.length > 0 && this.displayedResults.length > 0);

    // Don't update status with selection - the table highlight is enough
  }

  /**
   * Handle double-click / Enter on row
   */
  private onActivate(index: number): void {
    if (!this.checkAccess()) return;
    const result = this.resultsTable?.getResultAt(index);
    if (result) {
      const localId = result.itemId;
      if (localId === undefined) {
        const orphanKey = (result as SearchResult).itemKey ?? '?';
        const orphanLib = (result as SearchResult).libraryKey ?? '?';
        this.logger.warn(`Cannot open orphan result (${orphanLib}, ${orphanKey})`);
        this.setStatus(getString('search-notLocal'));
        return;
      }
      this.openItem(localId, result);
    }
  }

  /**
   * Open the selected item(s)
   * If multiple items are selected, selects them all in Zotero library
   * If single item, opens/navigates to it (with page if available)
   */
  private openSelected(): void {
    if (!this.checkAccess()) return;
    const results = this.resultsTable?.getSelectedResults() || [];

    if (results.length === 0) return;

    if (results.length === 1) {
      // Single selection: open with page navigation
      const result = results[0];
      const localId = result.itemId;
      if (localId === undefined) {
        const orphanKey = (result as SearchResult).itemKey ?? '?';
        const orphanLib = (result as SearchResult).libraryKey ?? '?';
        this.logger.warn(`Cannot open orphan result (${orphanLib}, ${orphanKey})`);
        this.setStatus(getString('search-notLocal'));
        return;
      }
      this.openItem(localId, result);
    } else {
      // Multiple selection: select all in Zotero library (skip orphans)
      const itemIds = results
        .map(r => r.itemId)
        .filter((id): id is number => id !== undefined);
      // Deduplicate in case same paper appears multiple times (different chunks)
      const uniqueIds = [...new Set(itemIds)];
      const orphanCount = results.length - itemIds.length;
      this.zoteroAPI.selectItems(uniqueIds);
      const orphanNote = orphanCount > 0 ? ' — ' + getString('search-missingCount', { count: orphanCount }) : '';
      this.setStatus(getString('search-selectedCount', { count: uniqueIds.length }) + orphanNote);
    }
  }

  private async openItem(itemId: number, result: SearchResult | HybridSearchResult): Promise<void> {
    try {
      await this.zoteroAPI.openResult(itemId, result);
    } catch (error) {
      this.logger.error('Failed to open item:', error);
      this.setStatus(getString('search-openFailed'));
    }
  }

  /**
   * Update status text
   */
  private setStatus(message: string): void {
    const statusEl = this.window?.document.getElementById('zotseek-status-text');
    if (statusEl) {
      statusEl.textContent = message;
    }
  }

  /**
   * Show context menu for selected items
   */
  private showContextMenu(event: MouseEvent, indices: number[]): void {
    this.logger.info(`Context menu triggered with ${indices.length} indices: ${indices.join(', ')}`);

    if (!this.window || indices.length === 0 || !this.checkAccess()) return;
    const snapshot = this.canReuseResults;
    const stillCurrent = () => snapshot === this.canReuseResults && this.checkAccess();

    const doc = this.window.document;
    const results = indices.map(i => this.resultsTable?.getResultAt(i)).filter(Boolean);
    if (results.length === 0) return;

    // Get unique item IDs (same paper might appear multiple times as different chunks).
    // Filter out orphan results that have no resolved local itemId.
    const itemIds = [
      ...new Set(
        results
          .map(r => r!.itemId)
          .filter((id): id is number => id !== undefined)
      ),
    ];
    const itemCount = itemIds.length;
    if (itemCount === 0) {
      this.logger.warn('Context menu skipped: all selected results are orphans (not in local library)');
      return;
    }

    // Create popup menu
    const popup = doc.createElementNS('http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul', 'menupopup');
    popup.id = 'zotseek-context-menu';

    // "Show in Library" option
    const showInLibrary = doc.createElementNS('http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul', 'menuitem');
    showInLibrary.setAttribute('label', itemCount === 1 ? getString('search-showInLibrary') : getString('search-showItemsInLibrary', { count: itemCount }));
    showInLibrary.addEventListener('command', () => {
      if (!stillCurrent()) return;
      if (itemCount === 1) {
        this.zoteroAPI.selectItem(itemIds[0]);
      } else {
        this.zoteroAPI.selectItems(itemIds);
      }
      this.setStatus(getString('search-selectedCount', { count: itemCount }));
    });
    popup.appendChild(showInLibrary);

    // Separator
    const sep1 = doc.createElementNS('http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul', 'menuseparator');
    popup.appendChild(sep1);

    // "Add to Collection" submenu
    const addToCollection = doc.createElementNS('http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul', 'menu');
    addToCollection.setAttribute('label', getString('search-addToCollection'));
    const collectionPopup = doc.createElementNS('http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul', 'menupopup');

    // "New collection..." entry (opens the export dialog with the selected items)
    const newCollectionItem = doc.createElementNS('http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul', 'menuitem');
    newCollectionItem.setAttribute('data-l10n-id', 'zotseek-export-addToCollectionNew');
    newCollectionItem.addEventListener('command', async () => {
      if (!stillCurrent()) return;
      await this.saveItemsAsNewCollection(itemIds, this.suggestedNameForQuery());
    });
    collectionPopup.appendChild(newCollectionItem);

    // Separator between "New collection..." and the existing-collections list.
    const sep = doc.createElementNS('http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul', 'menuseparator');
    collectionPopup.appendChild(sep);

    // Existing collections (fills the rest of the submenu)
    this.populateCollectionMenu(collectionPopup, itemIds, stillCurrent);
    addToCollection.appendChild(collectionPopup);
    popup.appendChild(addToCollection);

    // Add popup to document and show it
    doc.documentElement.appendChild(popup);
    (popup as any).openPopupAtScreen(event.screenX, event.screenY, true);

    // Clean up popup after it closes
    popup.addEventListener('popuphidden', () => {
      popup.remove();
    });
  }

  /**
   * Populate collection submenu with available collections
   */
  private populateCollectionMenu(popup: Element, itemIds: number[], stillCurrent: () => boolean): void {
    const doc = this.window?.document;
    if (!doc) return;
    sharedPopulateCollectionMenu({
      popup,
      items: itemIds,
      doc,
      logger: this.logger,
      onPickCollection: async (collectionID) => {
        if (stillCurrent()) await this.addItemsToCollection(itemIds, collectionID);
      },
    });
  }

  /**
   * Add items to a collection
   */
  private async addItemsToCollection(itemIds: number[], collectionId: number): Promise<void> {
    try {
      const { collectionName, addedCount } = await sharedAddItemsToCollection({
        items: itemIds,
        collectionID: collectionId,
        logger: this.logger,
      });
      this.setStatus(getString('export-statusExported', { count: addedCount, name: collectionName }));
    } catch (error: any) {
      const errorMsg = error?.message || error?.toString() || 'Unknown error';
      this.logger.error(`Failed to add items to collection: ${errorMsg}`);
      if (error?.stack) {
        nativeLog.debug(`Stack: ${error.stack}`);
      }
      this.setStatus(getString('search-addFailed'));
    }
  }

  /**
   * Compose a suggested collection name based on the current query and date.
   * Truncates long queries to 60 chars.
   */
  private suggestedNameForQuery(): string {
    const date = new Date().toISOString().slice(0, 10);
    const rawQuery = this.latest?.queries.join(' ' + this.combineOperator.toUpperCase() + ' ') ?? '';
    const MAX = 60;
    const truncQuery = rawQuery.length > MAX ? rawQuery.slice(0, MAX - 1) + '…' : rawQuery;
    if (truncQuery.length === 0) {
      return `${getString('export-results')} · ${date}`;
    }
    return `ZotSeek: “${truncQuery}” · ${date}`;
  }

  /**
   * Invoke the export dialog for the given item IDs and show a status summary.
   * Used by both the submenu "New collection..." entry and the footer button.
   */
  private async saveItemsAsNewCollection(itemIds: number[], suggestedName: string): Promise<void> {
    if (!this.window || itemIds.length === 0) return;
    try {
      const summary = await exportItemsToNewCollection({
        items: itemIds,
        suggestedName,
        window: this.window,
        logger: this.logger,
      });
      if (summary === null) return; // user canceled
      const base = getString('export-statusExported',
        { count: summary.addedCount, name: summary.collectionName });
      const full = summary.skippedCount > 0
        ? getString('export-statusExportedSkipped',
            { count: summary.addedCount, name: summary.collectionName, skipped: summary.skippedCount })
        : base;
      this.setStatus(full);
    } catch (error: any) {
      const msg = error?.message || error?.toString() || 'Unknown error';
      this.logger.error(`Export to collection failed: ${msg}`);
      if (error?.stack) nativeLog.debug(`Stack: ${error.stack}`);
      this.setStatus(getString('export-statusFailed'));
    }
  }

  /**
   * Footer button: export the full result set (deduped to unique items)
   * to a new collection.
   */
  private async saveAllResultsAsCollection(): Promise<void> {
    if (!this.resultsTable || !this.checkAccess()) return;
    // resultsTable.getResultItemIds() does NOT dedupe; in location-granularity
    // mode each row is a separate chunk with the same itemId. Dedupe here.
    const itemIds = [...new Set(this.resultsTable.getResultItemIds())];
    if (itemIds.length === 0) return;
    await this.saveItemsAsNewCollection(itemIds, this.suggestedNameForQuery());
  }

  /**
   * Enable/disable open button
   */
  private setOpenButtonEnabled(enabled: boolean): void {
    const btn = this.window?.document.getElementById('zotseek-open-btn') as HTMLButtonElement;
    if (btn) {
      btn.disabled = !enabled;
    }
  }

  /**
   * Enable/disable the Save Results as Collection button.
   */
  private setSaveCollectionButtonEnabled(enabled: boolean): void {
    const btn = this.window?.document.getElementById('zotseek-save-collection-btn') as HTMLButtonElement;
    if (btn) btn.disabled = !enabled;
  }

  /**
   * Close the dialog
   */
  private close(): void {
    this.window?.close();
  }

  /**
   * Open ZotSeek preferences pane
   */
  private openSettings(): void {
    try {
      const Z = getZotero();
      const mainWindow = Z?.getMainWindow();
      if (mainWindow) {
        // Open Zotero preferences dialog
        const prefsWin = mainWindow.openDialog(
          'chrome://zotero/content/preferences/preferences.xhtml',
          'zotero-prefs',
          'chrome,titlebar,toolbar,centerscreen'
        );

        // After preferences window opens, navigate to ZotSeek pane
        prefsWin.addEventListener('load', () => {
          setTimeout(() => {
            const zotseekPane = prefsWin.document.querySelector('richlistitem[value$="zotseek@zotero.org"]') as HTMLElement;
            if (zotseekPane) {
              zotseekPane.click();
            }
          }, 100);
        });
      }
    } catch (error) {
      this.logger.error('Failed to open settings:', error);
    }
  }

  /**
   * Cleanup (called from XHTML onunload)
   */
  cleanup(): void {
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.canReuseResults = undefined;
    this.cancelDelay();
    this.latest = undefined;
    this.pending = undefined;
    this.activeSearch?.abort();
    this.resultsTable?.destroy();
    this.resultsTable = null;
    this.rawResults = [];
    this.displayedResults = [];
    this.setSaveCollectionButtonEnabled(false);
    this.window = null;
    this.excludeItemId = undefined;  // Reset excluded item
    this.queryCount = 1;  // Reset to single query mode
    this.combineOperator = 'and';  // Reset operator
    this.andFormula = 'min';  // Reset formula
    this.logger.info('Search dialog cleaned up');
  }
}

// Export singleton for XHTML binding
export const zotseekDialogVTable = new ZotSeekDialogVTable();

// Set up for standalone dialog bundle - like BetterNotes does
// (Zotero is already declared at the top of the file)

// Initialize when DOM is ready
document.addEventListener("DOMContentLoaded", () => {
  init();
});

async function init() {
  try {
    await zotseekDialogVTable.init(window);
  } catch (error) {
    console.error('Failed to initialize dialog:', error);
    if (error instanceof Error) {
      console.error('Stack:', error.stack);
    }
  }
}

// Cleanup on window unload
window.addEventListener("unload", () => {
  zotseekDialogVTable.cleanup();
});
