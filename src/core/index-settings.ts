/** Shared by startup, preferences, the item column and the search and indexing services. */
export const DEFAULT_MODE = 'full';
export const DEFAULT_EXCLUDE_TAG = 'zotseek-exclude';

export const NUMBER_SETTINGS = {
  maxTokens: { min: 200, max: 8000, initial: 2000 },
  maxChunksPerPaper: { min: 1, max: 200, initial: 100 },
  topK: { min: 5, max: 100, initial: 20 },
  minSimilarityPercent: { min: 0, max: 100, initial: 30 },
} as const;

export type NumberSetting = keyof typeof NUMBER_SETTINGS;

export function boundedSetting(key: NumberSetting, value: unknown): number {
  const { min, max, initial } = NUMBER_SETTINGS[key];
  return typeof value === 'number' && Number.isInteger(value)
    ? Math.max(min, Math.min(max, value)) : initial;
}

export function getIndexingMode(zotero: any): 'abstract' | 'full' {
  const value = zotero?.Prefs?.get('zotseek.indexingMode', true);
  // Unsupported Intermediate must never opt the user into PDF processing.
  return value === 'abstract' || value === 'intermediate' ? 'abstract' : DEFAULT_MODE;
}

export function getExcludeTag(zotero: any): string {
  const tag = zotero.Prefs.get('zotseek.excludeTag', true);
  return typeof tag === 'string' ? tag.trim() : DEFAULT_EXCLUDE_TAG;
}

declare const Zotero: any;

export function hasExcludeTag(item: any, tag?: string): boolean {
  try {
    tag ??= getExcludeTag(Zotero);
    return !!tag && !!item?.getTags?.()?.some((entry: { tag: string }) => entry.tag === tag);
  } catch {
    return false;
  }
}

/** Include the source filter in query and UI result lifetimes. */
export function sourceFilter() {
  return getIndexingMode(Zotero) + (Zotero.Prefs?.get('zotseek.indexNotes', true) === true ? '+notes' : '');
}
