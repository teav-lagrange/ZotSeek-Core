/** Both the bootstrap sandbox and XUL dialogs receive Zotero directly. */
declare const Zotero: any;

export function getZotero(): any {
  return typeof Zotero === 'undefined' ? null : Zotero;
}

/** Zotero 11 throws when reading Server.port while its HTTP server is off. */
export function getZoteroServerPort(): number | undefined {
  try {
    return getZotero()?.Server?.port || undefined;
  } catch {
    return undefined;
  }
}
