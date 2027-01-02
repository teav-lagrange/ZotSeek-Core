import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '@fluent/syntax';
import { indexStatusLabel, type IndexColumnState } from '../src/ui/index-status-label';

// These messages are plain text. Exercise the same keys used by Zotero against
// each catalog, including the two warnings and the four visually blank cells.
const messages = new Map<string, string>();
(globalThis as any).Localization = class {
  formatMessagesSync(request: { id: string }[]) {
    return request.map(({ id }) => ({ value: messages.get(id) }));
  }
};

const glyphs: Record<IndexColumnState, string> = {
  N0: '', N1: '⚠︎', N2: '◌', N3: '✓', N4: '◐', N5: '', N6: '↻', N7: '⚠︎', N8: '⊘', UNKNOWN: '', loading: '',
};

for (const [locale, available, unavailable] of [
  ['en-US', 'Some passages are searchable', 'No passages are searchable'],
  ['fr-FR', 'Certains passages sont interrogeables', 'Aucun passage n’est interrogeable'],
  ['zh-CN', '部分段落可检索', '没有可检索的段落'],
]) {
  test(`#232 ${locale} distinguishes shared glyphs and reports only verified availability`, () => {
    messages.clear();
    const source = readFileSync(`locale/${locale}/zotseek.ftl`, 'utf8');
    for (const entry of parse(source, { withSpans: false }).body) {
      if (entry.type !== 'Message' || !entry.id.name.startsWith('zotseek-column-')) continue;
      const text = entry.value?.elements[0];
      assert.ok(text?.type === 'TextElement');
      messages.set(entry.id.name, text.value);
    }

    const labels = new Set<string>();
    for (const state of Object.keys(glyphs) as IndexColumnState[]) {
      const availability = state === 'N6' || state === 'N7' ? [false, true] : [['N2', 'N3', 'N4'].includes(state)];
      for (const searchable of availability) {
        const { glyph, label } = indexStatusLabel(state, searchable);
        assert.equal(glyph, glyphs[state], state);
        assert.ok(label.trim() && !label.startsWith('zotseek-'), state);
        assert.ok(!labels.has(label), state);
        labels.add(label);
        if (['N1', 'N2', 'N6', 'N7'].includes(state)) {
          assert.ok(label.includes(searchable ? available : unavailable), label);
        }
      }
    }
  });
}
