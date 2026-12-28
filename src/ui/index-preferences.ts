/** Indexing, search and automatic maintenance settings for one pane. */
import { getZotero } from '../utils/zotero-helper';
import { autoIndexManager } from '../core/auto-index-manager';
import type { Logger } from '../utils/logger';
import type { PreferenceEvents } from './preferences-events';

export class IndexPreferences {
  constructor(private readonly doc: Document, private readonly logger: Pick<Logger, 'debug'>) {}

  /**
   * Initialize preference values in UI elements
   */
  init(): void {
    const Z = getZotero();
    if (!Z) return;

    // Read current preference values
    const prefs = {
      indexingMode: Z.Prefs.get('zotseek.indexingMode', true) || 'abstract',
      maxTokens: Z.Prefs.get('zotseek.maxTokens', true) ?? 7500,
      maxChunksPerPaper: Z.Prefs.get('zotseek.maxChunksPerPaper', true) ?? 5,
      topK: Z.Prefs.get('zotseek.topK', true) ?? 20,
      minSimilarity: Z.Prefs.get('zotseek.minSimilarityPercent', true) ?? 30,
      excludeBooks: Z.Prefs.get('zotseek.excludeBooks', true) ?? true,
      excludeTag: Z.Prefs.get('zotseek.excludeTag', true) || 'zotseek-exclude',
      autoIndex: Z.Prefs.get('zotseek.autoIndex', true) ?? false,
      autoIndexDelay: Z.Prefs.get('zotseek.autoIndexDelay', true) ?? 10,
      mcpServer: Z.Prefs.get('zotseek.mcpServer.enabled', true) ?? false,
      indexScope: Z.Prefs.get('zotseek.indexScope', true) || 'user',
      autoCompact: Z.Prefs.get('zotseek.autoCompact', true) ?? true,
      indexNotes: Z.Prefs.get('zotseek.indexNotes', true) === true,
      noteIndexDelay: Z.Prefs.get('zotseek.noteIndexDelay', true) ?? 60,
    };

    this.logger.debug(`Loaded preferences: ${JSON.stringify(prefs)}`);

    // Set menulist values
    this.setMenulistValue('zotseek-pref-indexingMode', prefs.indexingMode);

    // Set input values
    this.setInputValue('zotseek-pref-maxTokens', prefs.maxTokens);
    this.setInputValue('zotseek-pref-maxChunksPerPaper', prefs.maxChunksPerPaper);
    this.setInputValue('zotseek-pref-topK', prefs.topK);
    this.setInputValue('zotseek-pref-minSimilarity', prefs.minSimilarity);

    // Set checkbox values
    this.setCheckboxValue('zotseek-pref-excludeBooks', prefs.excludeBooks);
    this.setCheckboxValue('zotseek-pref-autoIndex', prefs.autoIndex);
    this.setCheckboxValue('zotseek-pref-mcpServer', prefs.mcpServer);
    this.setCheckboxValue('zotseek-pref-autoCompact', prefs.autoCompact);
    this.setCheckboxValue('zotseek-pref-indexNotes', prefs.indexNotes);

    // Automatic compaction rides on Zotero.DB.onIdle, which only exists on
    // Zotero 10+. Disable the control rather than hide it, so the requirement
    // in the description text has something to explain.
    const autoCompactCheckbox = this.doc.getElementById('zotseek-pref-autoCompact') as any;
    if (autoCompactCheckbox && typeof Z?.DB?.onIdle !== 'function') {
      autoCompactCheckbox.disabled = true;
    }

    this.setInputValue('zotseek-pref-autoIndexDelay', prefs.autoIndexDelay);
    this.setInputValue('zotseek-pref-noteIndexDelay', prefs.noteIndexDelay);

    // Show/hide delay row based on auto-index state
    this.updateAutoIndexDelayVisibility(prefs.autoIndex);

    // Show/hide MCP server info/warning based on pref and Zotero.Server state
    this.updateMcpServerVisibility(prefs.mcpServer);

    // Set text input values
    this.setInputValue('zotseek-pref-excludeTag', prefs.excludeTag);

    // Set index scope menulist
    this.setMenulistValue('zotseek-pref-indexScope', prefs.indexScope);

    // Update mode cards to match current selection
    this.updateModeCards();
  }

  /**
   * Update the visual state of mode selection cards
   * Uses CSS classes for dark mode support
   */
  updateModeCards(): void {
    const doc = this.doc;
    const Z = getZotero();
    if (!Z) return;

    const currentMode = Z.Prefs.get('zotseek.indexingMode', true) || 'abstract';

    // Abstract card elements
    const abstractCard = doc.getElementById('zotseek-mode-abstract-card') as HTMLElement;
    const abstractRadio = doc.getElementById('zotseek-mode-abstract-radio') as HTMLElement;

    // Full card elements
    const fullCard = doc.getElementById('zotseek-mode-full-card') as HTMLElement;
    const fullRadio = doc.getElementById('zotseek-mode-full-radio') as HTMLElement;

    // Helper to update radio dot (uses CSS variable for theme support)
    const updateRadio = (radio: HTMLElement | null, selected: boolean) => {
      if (!radio) return;
      // Use CSS variable for border color
      radio.style.borderColor = selected ? 'var(--zotseek-blue)' : 'var(--zotseek-text-tertiary)';
      // Clear existing children
      while (radio.firstChild) {
        radio.removeChild(radio.firstChild);
      }
      // Add dot if selected (uses CSS variable for theme support)
      if (selected) {
        const dot = doc.createElement('span');
        dot.style.cssText = 'width: 8px; height: 8px; background: var(--zotseek-blue); border-radius: 50%;';
        radio.appendChild(dot);
      }
    };

    // Helper to swap CSS classes for card selection state
    const setCardSelected = (card: HTMLElement | null, selected: boolean) => {
      if (!card) return;
      card.classList.remove('zotseek-mode-card-selected', 'zotseek-mode-card-unselected');
      card.classList.add(selected ? 'zotseek-mode-card-selected' : 'zotseek-mode-card-unselected');
    };

    const abstract = currentMode === 'abstract';
    setCardSelected(abstractCard, abstract);
    updateRadio(abstractRadio, abstract);
    setCardSelected(fullCard, !abstract);
    updateRadio(fullRadio, !abstract);
  }

  bind(events: PreferenceEvents, refreshStats: () => void): void {
    const Z = getZotero();
    if (!Z) return;
    const input = (key: string) => this.doc.getElementById('zotseek-pref-' + key) as HTMLInputElement | null;
    const save = (key: string, value: string | number | boolean) => {
      Z.Prefs.set('zotseek.' + key, value, true);
      this.logger.debug(`${key} changed to: ${value}`);
    };
    this.bindMode(events, save, refreshStats);
    const scope = input('indexScope') as any;
    events.on(scope, 'command', () => {
      if (scope.selectedItem?.value) save('indexScope', scope.selectedItem.value);
    });

    for (const key of ['maxTokens', 'maxChunksPerPaper', 'topK', 'minSimilarity']) {
      const field = input(key);
      if (!field) continue;
      events.on(field, 'change', () => {
        const value = parseInt(field.value, 10);
        if (!isNaN(value)) save(key === 'minSimilarity' ? 'minSimilarityPercent' : key, value);
      });
    }
    for (const key of ['autoIndexDelay', 'noteIndexDelay']) {
      const field = input(key);
      if (!field) continue;
      events.on(field, 'change', () => {
        const value = Math.max(1, Math.min(300, parseInt(field.value, 10) || 1));
        field.value = String(value);
        save(key, value);
      });
    }
    const tag = input('excludeTag');
    if (tag) events.on(tag, 'change', () => save('excludeTag', tag.value.trim()));
    const toggle = (key: string, effect?: (enabled: boolean) => void) => {
      const field = input(key);
      if (!field) return;
      events.on(field, 'command', () => {
        const checked = field.checked === true;
        save(key === 'mcpServer' ? 'mcpServer.enabled' : key, checked);
        effect?.(checked);
      });
    };
    toggle('excludeBooks');
    toggle('indexNotes');
    toggle('autoCompact');
    toggle('autoIndex', enabled => {
      autoIndexManager.reload();
      this.updateAutoIndexDelayVisibility(enabled);
    });
    toggle('mcpServer', enabled => this.updateMcpServerVisibility(enabled));
  }

  private bindMode(events: PreferenceEvents, save: (key: string, value: string) => void, refresh: () => void): void {
    const doc = this.doc;
    const menu = doc.getElementById('zotseek-pref-indexingMode') as any;
    if (!menu) return;
    events.on(menu, 'command', () => {
      const mode = menu.selectedItem?.value;
      if (!mode) return;
      save('indexingMode', mode);
      this.updateModeCards();
      refresh();
    });
    for (const mode of ['abstract', 'full']) {
      events.on(doc.getElementById(`zotseek-mode-${mode}-card`), 'click', () => {
        menu.value = mode;
        menu.dispatchEvent(new (doc.defaultView as any).Event('command'));
      });
    }
  }

  /**
   * Helper to set menulist value
   */
  private setMenulistValue(menulistId: string, value: any): void {
    const menulist = this.doc.getElementById(menulistId) as any;
    if (!menulist) return;

    const strValue = String(value);
    const menupopup = menulist.querySelector('menupopup');
    if (menupopup) {
      const items = menupopup.querySelectorAll('menuitem');
      for (let i = 0; i < items.length; i++) {
        if (items[i].getAttribute('value') === strValue) {
          menulist.selectedIndex = i;
          break;
        }
      }
    }
  }

  /**
   * Helper to set input value
   */
  private setInputValue(inputId: string, value: any): void {
    const input = this.doc.getElementById(inputId) as HTMLInputElement;
    if (input && value !== undefined) {
      input.value = String(value);
    }
  }

  /**
   * Helper to set checkbox value
   */
  private setCheckboxValue(checkboxId: string, checked: boolean): void {
    const checkbox = this.doc.getElementById(checkboxId) as any;
    if (checkbox) {
      checkbox.checked = checked;
    }
  }

  /**
   * Dim the delay rows when auto-indexing is off.
   *
   * Both rows depend on the same checkbox: the note-edit path is reached from
   * the auto-index notifier, so with auto-indexing off the note delay does
   * nothing either, and a control that looks live while doing nothing misleads.
   */
  private updateAutoIndexDelayVisibility(enabled: boolean): void {
    const doc = this.doc;
    const rows: Array<[string, string]> = [
      ['zotseek-autoindex-delay-row', 'zotseek-pref-autoIndexDelay'],
      ['zotseek-noteindex-delay-row', 'zotseek-pref-noteIndexDelay'],
    ];
    for (const [rowId, inputId] of rows) {
      const delayRow = doc.getElementById(rowId);
      if (!delayRow) continue;
      (delayRow as HTMLElement).style.opacity = enabled ? '1' : '0.4';
      const input = doc.getElementById(inputId) as HTMLInputElement;
      if (input) input.disabled = !enabled;
    }
  }

  /**
   * Show/hide the MCP server info box and warning based on enabled state
   * and whether Zotero's local HTTP server is active.
   */
  private updateMcpServerVisibility(enabled: boolean): void {
    const doc = this.doc;
    const infoDiv = doc.getElementById('zotseek-mcpserver-info') as HTMLElement | null;
    const warningEl = doc.getElementById('zotseek-mcpserver-warning') as HTMLElement | null;
    const cmdEl = doc.getElementById('zotseek-mcpserver-command') as HTMLElement | null;

    if (!enabled) {
      if (infoDiv) infoDiv.style.display = 'none';
      if (warningEl) warningEl.style.display = 'none';
      return;
    }

    // Check if Zotero's local HTTP server is running
    const Z = getZotero();
    const port = (Z as any)?.Server?.port;

    if (port) {
      if (infoDiv) infoDiv.style.display = 'block';
      if (warningEl) warningEl.style.display = 'none';
      // Update command with actual port if it differs from the default
      if (cmdEl && port !== 23119) {
        cmdEl.textContent = `claude mcp add --transport http --scope user zotseek http://localhost:${port}/zotseek/mcp`;
      } else if (cmdEl) {
        cmdEl.textContent = 'claude mcp add --transport http --scope user zotseek http://localhost:23119/zotseek/mcp';
      }
    } else {
      if (infoDiv) infoDiv.style.display = 'none';
      if (warningEl) warningEl.style.display = 'block';
    }
  }
}
