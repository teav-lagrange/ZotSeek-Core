/** Track listeners for the lifetime of one preferences pane, including the host search box. */
export class PreferenceEvents {
  private readonly cleanup: Array<() => void> = [];
  private closed = false;

  on(target: EventTarget | null | undefined, event: string, handler: () => void): void {
    if (!target || this.closed) return;
    target.addEventListener(event, handler);
    this.cleanup.push(() => target.removeEventListener(event, handler));
  }

  destroy(): void {
    this.closed = true;
    for (const remove of this.cleanup.splice(0)) {
      try { remove(); } catch { /* Zotero may have destroyed the window already. */ }
    }
  }
}

/**
 * Returns true when the preferences document is still alive and usable.
 * Guards DOM touches after long awaits (e.g. after reindexForActiveModel
 * returns, the user may have closed the prefs window).
 */
export function docAlive(doc: any): boolean {
  try { return !!doc && !!doc.getElementById; } catch { return false; }
}

/** Groups open by default; all others start collapsed. */
const DEFAULT_OPEN_GROUPS = new Set(['zotseek-group-status', 'zotseek-group-models']);

function applyDefaultGroupStates(doc: any): void {
  const groups = doc.querySelectorAll('details.zotseek-prefs-group');
  for (const g of groups) {
    if (DEFAULT_OPEN_GROUPS.has(g.id)) g.setAttribute('open', '');
    else g.removeAttribute('open');
  }
}

/**
 * Zotero's settings search reveals matching rows by data-search-strings,
 * but content inside a closed details element would stay hidden. While a
 * search term is active, open every group; restore defaults when cleared.
 * If the search field cannot be found (Zotero DOM change), do nothing:
 * groups remain manually collapsible.
 */
export function initPrefsGroupSearchSync(doc: any, events: PreferenceEvents): void {
  try {
    const winDoc = doc.ownerGlobal?.document || doc;
    const searchBox: any = winDoc.getElementById('prefs-search')
      || winDoc.querySelector('search-textbox, input[type="search"]');
    if (!searchBox) return;
    const onInput = () => {
      try {
        if (!docAlive(doc)) return;
        const term = String(searchBox.value || '').trim();
        if (term) {
          const groups = doc.querySelectorAll('details.zotseek-prefs-group');
          for (const g of groups) g.setAttribute('open', '');
        } else {
          applyDefaultGroupStates(doc);
        }
      } catch { /* pane going away; nothing to sync */ }
    };
    events.on(searchBox, 'input', onInput);
    events.on(searchBox, 'command', onInput);
    onInput();
  } catch { /* non-fatal: groups still usable manually */ }
}
