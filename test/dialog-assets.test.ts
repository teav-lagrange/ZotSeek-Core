import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { version } from '../manifest.json';
import { dialogURL } from '../src/ui/dialog-url';
import dialogs from '../src/ui/dialogs.json';
const { stageDialogs, verifyDialogs } = require('../scripts/dialog-assets.js');

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zotseek-dialogs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const content = join(root, 'content');
  mkdirSync(join(content, 'scripts'), { recursive: true });
  function build(release: string) {
    for (const view of Object.keys(dialogs)) {
      copyFileSync(join('content', view + '.xhtml'), join(content, view + '.xhtml'));
    }
    stageDialogs(root, release);
    for (const script of Object.values(dialogs)) {
      writeFileSync(join(content, 'dialogs', release, script + '.js'), '/* bundle */');
    }
    verifyDialogs(root, release);
  }
  return { root, content, build };
}

test('upgrading changes both cached resource paths and removes older builds', t => {
  const { content, build } = fixture(t);
  for (const script of Object.values(dialogs)) {
    writeFileSync(join(content, 'scripts', script + '.js'), '/* legacy */');
  }
  build('1.0.0');
  build(version);
  assert.ok(!existsSync(join(content, 'dialogs', '1.0.0')));
  for (const view of Object.keys(dialogs) as (keyof typeof dialogs)[]) {
    const url = new URL(dialogURL(view));
    assert.equal(url.href, `chrome://zotseek/content/dialogs/${version}/${view}.xhtml`);
    assert.ok(existsSync(join(content, 'dialogs', version, view + '.xhtml')));
    const script = dialogs[view] + '.js';
    assert.equal(new URL(script, url).pathname, `/content/dialogs/${version}/${script}`);
    assert.ok(!existsSync(join(content, 'scripts', script)));
  }
});

test('reject mixed versions and a dialog pointing at the unversioned script', t => {
  const { root, content, build } = fixture(t);
  build(version);
  assert.throws(() => verifyDialogs(root, '1.0.0'), /Stale dialog build/);
  const dir = join(content, 'dialogs', version);
  writeFileSync(join(dir, 'searchDialogVTable.xhtml'),
    '<script src="chrome://zotseek/content/scripts/search-dialog-vtable.js"/>');
  assert.throws(() => verifyDialogs(root, version), /Invalid or stale dialog assets/);
});
