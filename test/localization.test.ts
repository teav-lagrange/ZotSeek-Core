import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parse } from '@fluent/syntax';

function catalog(locale: string, file: string) {
  const path = `locale/${locale}/${file}`;
  const messages = new Map<string, { value: boolean; attributes: string[]; variables: string[] }>();
  for (const entry of parse(readFileSync(path, 'utf8'), { withSpans: false }).body) {
    if (entry.type === 'Junk') assert.fail(`${path} has invalid Fluent syntax in ${entry.content}`);
    if (entry.type !== 'Message') continue;
    const key = entry.id.name;
    assert.ok(!messages.has(key), `Duplicate ${key} in ${path}`);
    const variables = new Set<string>();
    JSON.stringify(entry, (_key, node) => {
      if (node?.type === 'VariableReference') variables.add(node.id.name);
      return node;
    });
    messages.set(key, {
      value: entry.value !== null,
      attributes: entry.attributes.map(attribute => attribute.id.name).sort(),
      variables: [...variables].sort(),
    });
  }
  return messages;
}

for (const file of ['zotseek.ftl', 'zotseek-menu.ftl']) {
  const reference = catalog('en-US', file);
  for (const locale of ['fr-FR', 'zh-CN']) {
    test(`${locale}/${file} matches the English messages, attributes and variables`, () => {
      const actual = catalog(locale, file);
      assert.deepEqual([...actual.keys()].sort(), [...reference.keys()].sort());
      for (const [key, spec] of reference) assert.deepEqual(actual.get(key), spec, key);
    });
  }
}

test('XHTML and literal getString calls reference Fluent messages', () => {
  const messages = catalog('en-US', 'zotseek.ftl');
  for (const file of readdirSync('content').filter(path => path.endsWith('.xhtml'))) {
    const source = readFileSync('content/' + file, 'utf8');
    for (const [, id] of source.matchAll(/data-l10n-id="(zotseek-[^"]+)"/g)) {
      assert.ok(messages.has(id), `${file} uses undefined ${id}`);
    }
  }
  const sources = ['src/index.ts', ...readdirSync('src/ui').filter(f => f.endsWith('.ts')).map(f => 'src/ui/' + f)];
  for (const file of sources) {
    const source = readFileSync(file, 'utf8');
    for (const [, key] of source.matchAll(/\bgetString\(\s*['"]([\w-]+)['"]\s*[,)]/g)) {
      assert.ok(messages.get('zotseek-' + key)?.value, `${file} needs a value for zotseek-${key}`);
    }
  }
});
