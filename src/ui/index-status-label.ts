import { getString } from '../utils/locale';

// A blank cell or shared warning symbol still needs its own accessible text.
const labels = {
  N0: ['', 'column-notIndexed'],
  N1: ['⚠︎', 'column-firstFailed'],
  N2: ['◌', 'column-firstIncomplete'],
  N3: ['✓', 'column-indexed'],
  N4: ['◐', 'column-limited'],
  N5: ['', 'column-empty'],
  N6: ['↻', 'column-updateNeeded', 'column-updateNeededSearchable'],
  N7: ['⚠︎', 'column-updateFailed', 'column-updateFailedSearchable'],
  N8: ['⊘', 'column-excluded'],
  UNKNOWN: ['', 'column-unknown'],
  loading: ['', 'column-loading'],
} as const;

export type IndexColumnState = keyof typeof labels;

export function indexStatusLabel(state: IndexColumnState, searchable: boolean): { glyph: string; label: string } {
  const [glyph, key, withPassages] = labels[state];
  return { glyph, label: getString(searchable && withPassages ? withPassages : key) };
}
