import { nativeLog } from '../utils/logger';
/**
 * Similar Documents Dialog with VirtualizedTableHelper
 * 
 * Shows documents similar to the selected item in a native Zotero table
 */

import { SearchResultsTable } from './results-table';
import type { SearchAPI } from '../core/search-service';
import type { SearchResult } from '../core/search-engine';
import { Logger } from '../utils/logger';
import { getZotero } from '../utils/zotero-helper';
import { itemTitle } from '../utils/item-metadata';
import { getString } from '../utils/locale';
import { exportItemsToNewCollection } from './collection-export';

class SimilarDocumentsDialog {
  private logger: Logger;
  private resultsTable: SearchResultsTable | null = null;
  private results: SearchResult[] = [];
  private sourceItemId: number | null = null;
  private sourceTitle: string | null = null;
  private activeSearch?: AbortController;

  constructor() {
    this.logger = new Logger('SimilarDocumentsDialog');
  }

  /**
   * Initialize the dialog
   */
  async init(win: Window): Promise<void> {
    this.logger.info('Initializing similar documents dialog');

    // Register FTL for localization
    (win as any).MozXULElement?.insertFTLIfNeeded('zotseek.ftl');

    try {
      // Get the source item ID from window arguments (primitives only, no live objects)
      let windowArgs = (win as any).arguments?.[0];
      // Unwrap XPConnect compartment wrapper if needed (Better Notes pattern)
      if (windowArgs && !windowArgs.sourceItemId && windowArgs.wrappedJSObject) {
        windowArgs = windowArgs.wrappedJSObject;
      }
      if (windowArgs?.sourceItemId) {
        this.sourceItemId = typeof windowArgs.sourceItemId === 'number'
          ? windowArgs.sourceItemId
          : parseInt(windowArgs.sourceItemId, 10);
        this.sourceTitle = windowArgs.sourceTitle || null;
        this.logger.debug('Source item ID:', this.sourceItemId);
      }

      // Initialize the results table
      this.resultsTable = new SearchResultsTable({
        containerId: 'similar-documents-results-container',
        onSelectionChange: (indices) => this.onSelectionChange(indices),
        onActivate: (index) => this.onActivate(index),
      });

      await this.resultsTable.init(win);
      if (!this.resultsTable || win.closed) return;
      this.logger.debug('Results table initialized');

      // Set up event handlers
      this.setupEventHandlers(win);

      // Automatically search for similar documents
      if (this.sourceItemId) {
        await this.findSimilarDocuments();
      }

    } catch (error) {
      this.logger.error('Failed to initialize dialog:', error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.setStatus(getString('similar-initFailed', { error: errorMessage }), 'error');
      // Log the full error for debugging
      if (error instanceof Error && error.stack) {
        this.logger.error('Error stack:', error.stack);
      }
    }
  }

  /**
   * Set up event handlers
   */
  private setupEventHandlers(win: Window): void {
    const doc = win.document;

    // Open button
    const openBtn = doc.getElementById('similar-documents-open-btn');
    openBtn?.addEventListener('command', () => this.openSelected());

    const saveCollectionBtn = doc.getElementById('similar-documents-save-collection-btn');
    saveCollectionBtn?.addEventListener('command', () => this.saveResultsAsCollection());

    // Close button
    const closeBtn = doc.getElementById('similar-documents-close-btn');
    closeBtn?.addEventListener('command', () => this.close());

    // Keyboard shortcuts
    doc.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        this.close();
      } else if (e.key === 'Enter' && !e.shiftKey) {
        this.openSelected();
      }
    });
  }

  /**
   * Find similar documents to the source item
   */
  private async findSimilarDocuments(): Promise<void> {
    if (!this.sourceItemId) {
      this.setStatus(getString('similar-noSource'), 'error');
      return;
    }

    this.activeSearch?.abort();
    const controller = new AbortController();
    this.activeSearch = controller;
    const isCurrent = () => this.activeSearch === controller && !controller.signal.aborted && !window.closed;
    try {
      this.setStatus(getString('similar-finding'), 'loading');

      // Make sure we have Zotero available
      const Z = getZotero();
      if (!Z) {
        throw new Error('Zotero not available');
      }

      const api: SearchAPI = Z.ZotSeek.api;

      // Set source document title (passed as primitive, no cross-window access needed)
      if (this.sourceTitle) {
        this.setSourceInfo(this.sourceTitle);
      } else {
        // Fallback: fetch title from Zotero if not passed
        try {
          const sourceItem = await Z.Items.getAsync(this.sourceItemId);
          if (!isCurrent()) return;
          if (sourceItem) {
            const fetchedTitle: string = itemTitle(sourceItem);
            this.sourceTitle = fetchedTitle;
            this.setSourceInfo(fetchedTitle);
          }
        } catch (e) {
          if (!isCurrent()) return;
          this.logger.warn('Could not fetch source item title:', e);
        }
      }

      // Find similar documents
      this.setStatus(getString('similar-searching'), 'loading');
      this.logger.debug('Source item ID:', this.sourceItemId);

      const { topK, minSimilarity } = api.searchPreferences();
      const results = await api.findSimilar(this.sourceItemId, {
        topK, minSimilarity,
        signal: controller.signal,
        onRetry: () => {
          if (isCurrent()) this.setStatus(getString('search-retrying'), 'loading');
        },
      });
      if (!isCurrent()) return;
      if (results.length === 0) {
        this.setStatus(getString('similar-noResults'), 'info');
        this.results = [];
        await this.resultsTable?.setResults([]);
        return;
      }

      // Store results
      this.results = results;

      await this.resultsTable?.setResults(this.results);
      if (!isCurrent()) return;

      // Update status
      this.setStatus(getString('similar-found', { count: results.length }), 'success');
      
      // Enable open button if we have results
      this.setOpenButtonEnabled(true);
      this.setSaveCollectionButtonEnabled(true);

      // Select first result
      this.resultsTable?.selectIndex(0);

    } catch (error) {
      if (!isCurrent()) return;
      if ((error as Error)?.name === 'SearchBusyError') {
        this.setStatus(getString('search-indexBusy'), 'error');
        return;
      }
      this.logger.error('Search failed:', error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.setStatus(getString('similar-searchFailed', { error: errorMessage }), 'error');
      // Log the full error for debugging
      if (error instanceof Error && error.stack) {
        this.logger.error('Error stack:', error.stack);
      }
    } finally {
      if (this.activeSearch === controller) this.activeSearch = undefined;
    }
  }

  /**
   * Handle selection change
   */
  private onSelectionChange(indices: number[]): void {
    this.setOpenButtonEnabled(indices.length > 0);
  }

  /**
   * Handle double-click/enter on row
   */
  private onActivate(index: number): void {
    this.openItem(index);
  }

  /**
   * Open selected documents
   */
  private openSelected(): void {
    const selected = this.resultsTable?.getSelectedResult();
    if (selected) {
      // The results table stores AnySearchResult; this dialog only ever puts
      // SearchResult instances into it, so the cast is safe.
      const index = this.results.indexOf(selected as SearchResult);
      if (index >= 0) {
        this.openItem(index);
      }
    }
  }

  /**
   * Footer button: export the full results set (deduped) to a new collection.
   */
  private async saveResultsAsCollection(): Promise<void> {
    if (!this.resultsTable || this.results.length === 0) return;
    // Dedupe: getResultItemIds() returns one entry per row, not per item.
    const itemIds = [...new Set(this.resultsTable.getResultItemIds())];
    if (itemIds.length === 0) return;

    const date = new Date().toISOString().slice(0, 10);
    const MAX = 60;
    const rawTitle = (this.sourceTitle || '').trim();
    const truncTitle = rawTitle.length > MAX ? rawTitle.slice(0, MAX - 1) + '…' : rawTitle;
    const suggestedName = truncTitle.length > 0
      ? `${getString('export-similarTitle', { title: truncTitle })} · ${date}`
      : `${getString('export-similarResults')} · ${date}`;

    try {
      const summary = await exportItemsToNewCollection({
        items: itemIds,
        suggestedName,
        window,
        logger: this.logger,
      });
      if (summary === null) return;
      const base = getString('export-statusExported',
        { count: summary.addedCount, name: summary.collectionName });
      const full = summary.skippedCount > 0
        ? getString('export-statusExportedSkipped',
            { count: summary.addedCount, name: summary.collectionName, skipped: summary.skippedCount })
        : base;
      this.setStatus(full, 'success');
    } catch (error: any) {
      const msg = error?.message || error?.toString() || 'Unknown error';
      this.logger.error(`Export to collection failed: ${msg}`);
      if (error?.stack) this.logger.error('Error stack:', error.stack);
      this.setStatus(getString('export-statusFailed'), 'error');
    }
  }

  /**
   * Open a specific item
   */
  private openItem(index: number): void {
    if (index < 0 || index >= this.results.length) return;

    const result = this.results[index];
    const localId = result.itemId;
    if (localId === undefined) {
      this.logger.warn(`Cannot open orphan result (${result.libraryKey}, ${result.itemKey})`);
      this.setStatus(getString('search-notLocal'), 'error');
      return;
    }
    const Z = getZotero();
    if (!Z) return;

    try {
      // Select the item in the library
      const zp = Z.getActiveZoteroPane();
      if (zp && zp.selectItem) {
        zp.selectItem(localId);
        this.logger.info(`Opened item: ${result.itemId}`);
        
        // Close dialog after opening
        this.close();
      }
    } catch (error) {
      this.logger.error('Failed to open item:', error);
    }
  }

  /**
   * Set the source document info
   */
  private setSourceInfo(title: string): void {
    const statusText = window.document.getElementById('similar-documents-source-text');
    if (statusText) {
      const truncatedTitle = title.length > 80 ? title.substring(0, 77) + '...' : title;
      statusText.setAttribute('value', getString('similar-similarTo') + truncatedTitle);
    }
  }

  /**
   * Set status message
   */
  private setStatus(message: string, type: 'info' | 'loading' | 'success' | 'error' = 'info'): void {
    const statusText = window.document.getElementById('similar-documents-status-text');
    if (statusText) {
      statusText.setAttribute('value', message);
      
      // Set color based on type
      const color = {
        info: '#666',
        loading: '#1976d2',
        success: '#4caf50',
        error: '#f44336',
      }[type];
      statusText.style.color = color;
    }
  }

  /**
   * Enable/disable open button
   */
  private setOpenButtonEnabled(enabled: boolean): void {
    const openBtn = window.document.getElementById('similar-documents-open-btn');
    if (openBtn) {
      if (enabled) {
        openBtn.removeAttribute('disabled');
      } else {
        openBtn.setAttribute('disabled', 'true');
      }
    }
  }

  /**
   * Enable/disable the Save Results as Collection button.
   */
  private setSaveCollectionButtonEnabled(enabled: boolean): void {
    const btn = window.document.getElementById('similar-documents-save-collection-btn');
    if (!btn) return;
    if (enabled) btn.removeAttribute('disabled');
    else btn.setAttribute('disabled', 'true');
  }

  /**
   * Close the dialog
   */
  private close(): void {
    // Close the current dialog window, not the main window
    if (window && window.close) {
      window.close();
    }
  }

  /**
   * Clean up resources
   */
  cleanup(): void {
    this.activeSearch?.abort();
    this.resultsTable?.destroy();
    this.resultsTable = null;
    this.results = [];
    this.sourceItemId = null;
    this.sourceTitle = null;
    this.logger.debug('Dialog cleaned up');
  }
}

// Create singleton instance
export const similarDocumentsDialog = new SimilarDocumentsDialog();

// Set up for standalone dialog bundle
declare const Zotero: any;

// Initialize when DOM is ready
document.addEventListener("DOMContentLoaded", () => {
  init();
});

async function init() {
  try {
    await similarDocumentsDialog.init(window);
  } catch (error: any) {
    const message = error?.message || error?.toString() || 'Unknown error';
    const stack = error?.stack || '';
    nativeLog.debug(`Failed to initialize similar documents dialog: ${message}`);
    if (stack) nativeLog.debug(`Stack: ${stack}`);
  }
}

// Cleanup on window unload
window.addEventListener("unload", () => {
  similarDocumentsDialog.cleanup();
});
