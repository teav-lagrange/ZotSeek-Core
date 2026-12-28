import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Static guards for platform changes in Zotero 11 (Firefox 153) that fail
 * silently, so nothing else would catch a regression:
 *
 * - Services.scriptloader refuses file: and jar:file: URLs unless
 *   allowUnsafeURL is passed. Zotero keeps a temporary pref that still lets
 *   loadSubScript() through and has said it will turn it off; with the pref
 *   off, a bootstrap that calls loadSubScript() never loads the plugin.
 * - hidden, collapsed, selected, disabled and checked are matched on presence
 *   alone, so checked="false" in markup means checked.
 * - A library tab's id is no longer always 'zotero-pane'.
 * - Each library view has its own toolbar, and onMainWindowLoad runs before any
 *   of them exists; only onLibraryViewLoad reports them.
 * - chrome: documents get a CSP that blocks inline scripts and event handlers.
 *   Zotero turns it off with a pref it has said it will drop.
 *
 * Node cannot run any of this, so the rules are pinned on the source text.
 */

const rootDir = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.resolve(rootDir, rel), 'utf8');

function walk(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.resolve(rootDir, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(rel, ext));
    else if (entry.name.endsWith(ext)) out.push(rel);
  }
  return out;
}

/** Drop comment lines, so prose that names an old API does not trip a guard. */
function codeLines(source: string): string[] {
  return source.split('\n').filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line));
}

describe('Zotero 11 compatibility guards', () => {
  test('bootstrap.js loads the bundle with allowUnsafeURL', () => {
    const code = codeLines(read('bootstrap.js')).join('\n');
    assert.match(code, /loadSubScriptWithOptions\(/);
    assert.match(code, /allowUnsafeURL:\s*true/);
    assert.doesNotMatch(code, /loadSubScript\(/, 'loadSubScript() refuses file: URLs on Firefox 153');
  });

  test('no boolean XUL attribute is written with the value "false"', () => {
    const offenders: string[] = [];
    for (const file of walk('content', '.xhtml')) {
      read(file).split('\n').forEach((line, i) => {
        if (/\b(hidden|collapsed|selected|disabled|checked)="false"/.test(line)) {
          offenders.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    assert.deepEqual(offenders, [], 'on Firefox 153 any value, "false" included, means true');
  });

  test("no code names the library tab by the id 'zotero-pane'", () => {
    const offenders: string[] = [];
    for (const file of walk('src', '.ts')) {
      codeLines(read(file)).forEach((line) => {
        if (/['"`]zotero-pane['"`]/.test(line)) offenders.push(`${file}: ${line.trim()}`);
      });
    }
    assert.deepEqual(offenders, [], 'use ZoteroPane.selectItems() or Zotero_Tabs.selectedIsLibrary');
  });

  test('the install and update gates require Zotero 11', () => {
    const app = JSON.parse(read('manifest.json')).applications.zotero;
    const update = JSON.parse(read('update.json')).addons[app.id].updates[0].applications.zotero;
    for (const gate of [app, update]) {
      assert.equal(gate.strict_min_version, '11.0');
      assert.equal(gate.strict_max_version, '11.*');
    }
  });

  test('bootstrap.js forwards the library view hook', () => {
    const code = codeLines(read('bootstrap.js')).join('\n');
    assert.match(code, /function onLibraryViewLoad\(/);
    assert.match(code, /hooks\.onLibraryViewLoad\(/);
  });

  test('both results dialogs use the shared stylesheet and translated Fluent messages', () => {
    assert.ok(read('content/searchDialog.css').trim());
    for (const dialog of ['searchDialogVTable', 'similarDocumentsDialog']) {
      const markup = read(`content/${dialog}.xhtml`);
      assert.ok(markup.includes('chrome://zotseek/content/searchDialog.css'));
      assert.ok(markup.includes('rel="localization" href="zotseek.ftl"'));
      const ids = [...markup.matchAll(/data-l10n-id="([^"]+)"/g)].map(match => match[1]);
      assert.ok(ids.length > 0);
      for (const locale of ['en-US', 'zh-CN']) {
        const messages = read(`locale/${locale}/zotseek.ftl`);
        const keys = new Set([...messages.matchAll(/^([\w-]+)\s*=/gm)].map(match => match[1]));
        assert.deepEqual(ids.filter(id => !keys.has(id)), [], `${dialog} in ${locale}`);
      }
    }
  });

  test('no markup carries an inline script or event handler', () => {
    const offenders: string[] = [];
    for (const file of [...walk('content', '.xhtml'), ...walk('content', '.html')]) {
      const markup = read(file).replace(/<!--[\s\S]*?-->/g, '');
      for (const tag of markup.match(/<[a-zA-Z][^>]*>/g) || []) {
        if (/\son[a-z]+\s*=/.test(tag)) offenders.push(`${file}: ${tag.slice(0, 80)}`);
        if (/^<(html:)?script\b/.test(tag) && !/\ssrc\s*=/.test(tag)) offenders.push(`${file}: ${tag}`);
      }
    }
    assert.deepEqual(offenders, [], 'attach the handler from a script file');
  });
});
