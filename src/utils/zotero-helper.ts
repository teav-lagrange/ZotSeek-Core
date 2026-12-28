/** Both the bootstrap sandbox and XUL dialogs receive Zotero directly. */
declare const Zotero: any;

export function getZotero(): any {
  return typeof Zotero === 'undefined' ? null : Zotero;
}
