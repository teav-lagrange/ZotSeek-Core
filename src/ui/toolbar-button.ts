import { Logger } from '../utils/logger';
import { getString } from '../utils/locale';
import { inlineThemeColor } from './icon-svg';
import { searchDialogWithVTable } from './search-dialog-with-vtable';
import { similarDocumentsWrapper } from './similar-documents-wrapper';

declare const Zotero: any;
const iconURL = 'chrome://zotseek/content/icons/icon-toolbar.svg';
const pluginID = 'zotseek@zotero.org';

type View = { getElement(id: string): any };
type ReaderEvent = {
  reader: { itemID: number };
  params: { annotation?: { text?: string }; selectionText?: string };
  doc: Document;
  append(entry: Element | { label: string; onCommand(): void }): void;
};

/** Own one button per library view. Reader controls use documented rendering events. */
export class ToolbarButton {
  private readonly logger = new Logger('Toolbar');
  private readonly views = new Map<View, { win: Window; destroy(): void }>();
  private readonly readerNodes = new Set<WeakRef<Element>>();
  private readerAPI: any;
  private icon = '';

  add(win: Window, view: View): void {
    if (this.views.has(view)) return;
    const toolbar = view.getElement('zotero-items-toolbar');
    if (!toolbar) return;
    const doc = toolbar.ownerDocument;
    const button = doc.createXULElement('toolbarbutton');
    const label = getString('toolbar-openZotSeek');
    button.setAttribute('class', 'zotero-tb-button zotseek-toolbar-button');
    button.setAttribute('tooltiptext', label);
    button.setAttribute('aria-label', label);
    button.style.listStyleImage = 'url("' + iconURL + '")';
    button.style.fill = 'currentColor';
    button.style.setProperty('-moz-context-properties', 'fill, fill-opacity');
    const open = () => searchDialogWithVTable.open(undefined, undefined, win);
    button.addEventListener('command', open);
    const search = view.getElement('zotero-tb-search');
    toolbar.insertBefore(button, search?.parentNode === toolbar ? search : null);
    this.views.set(view, { win, destroy() {
      button.removeEventListener('command', open);
      button.remove();
    } });
  }

  remove(view: View): void {
    this.views.get(view)?.destroy();
    this.views.delete(view);
  }

  removeWindow(win: Window): void {
    for (const [view, entry] of this.views) if (entry.win === win) this.remove(view);
  }

  private source(reader: ReaderEvent['reader']) {
    const attachment = Zotero.Items.get(reader.itemID);
    return attachment?.parentItem ?? attachment;
  }

  private append(event: ReaderEvent, button: HTMLElement) {
    for (const ref of this.readerNodes) {
      if (!ref.deref()?.isConnected) this.readerNodes.delete(ref);
    }
    event.append(button);
    this.readerNodes.add(new WeakRef(button));
  }

  private readonly render = (event: ReaderEvent) => {
    const button = event.doc.createElement('button');
    button.className = 'toolbar-button zotseek-reader-button';
    button.tabIndex = -1;
    button.title = getString('toolbar-findSimilar');
    button.setAttribute('aria-label', button.title);
    if (this.icon) button.innerHTML = this.icon;
    else button.textContent = 'ZotSeek';
    const { reader } = event;
    button.addEventListener('click', () => {
      const item = this.source(reader);
      if (item) similarDocumentsWrapper.open(item);
    });
    this.append(event, button);
  };

  private readonly selection = (event: ReaderEvent) => {
    const text = event.params.annotation?.text?.trim();
    if (!text || text.length < 3) return;
    const button = event.doc.createElement('button');
    button.className = 'zotseek-reader-selection';
    button.textContent = getString('menu-findRelated');
    const { reader } = event;
    button.addEventListener('click', () => searchDialogWithVTable.open(text, this.source(reader)?.id));
    this.append(event, button);
  };

  private readonly context = ({ reader, append, params }: ReaderEvent) => {
    // Never reuse a previous selection after the user changes page or reader.
    const text = (params.annotation?.text ?? params.selectionText)?.trim();
    if (text && text.length >= 3) append({
      label: getString('menu-findRelated'),
      onCommand: () => searchDialogWithVTable.open(text, this.source(reader)?.id),
    });
  };

  private readonly listeners = [
    ['renderToolbar', this.render],
    ['renderTextSelectionPopup', this.selection],
    ['createViewContextMenu', this.context],
  ] as const;

  async startReader(): Promise<void> {
    if (this.readerAPI) return;
    const api = this.readerAPI = Zotero.Reader;
    try {
      for (const [name, handler] of this.listeners) api.registerEventListener(name, handler, pluginID);
      const response = await Zotero.HTTP.request('GET', iconURL, {});
      if (this.readerAPI === api) this.icon = inlineThemeColor(response.response);
    } catch (error) {
      this.logger.warn('Reader setup failed', error);
    }
  }

  stop(): void {
    for (const view of this.views.keys()) this.remove(view);
    for (const [name, handler] of this.listeners) this.readerAPI?.unregisterEventListener(name, handler);
    this.readerAPI = null;
    for (const ref of this.readerNodes) ref.deref()?.remove();
    this.readerNodes.clear();
  }
}

export const toolbarButton = new ToolbarButton();
