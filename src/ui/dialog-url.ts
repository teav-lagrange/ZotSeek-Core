import { version } from '../../manifest.json';
import type dialogs from './dialogs.json';

// Zotero caches both XUL documents and their scripts by resolved path across
// XPI upgrades. Each release ships the two together at a new physical path.
export function dialogURL(name: keyof typeof dialogs): string {
  return `chrome://zotseek/content/dialogs/${version}/${name}.xhtml`;
}
