import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { MODELS } from '../src/core/model-registry';

const { verifyBundledModel, modelPath } = require('../scripts/bundled-model.js');
const root = resolve(__dirname, '..');

function isolated(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'zotseek-weights-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, modelPath);
  mkdirSync(dirname(file), { recursive: true });
  return { dir, file };
}

test('the build verifies the model selected as bundled in the registry', () => {
  assert.deepEqual(MODELS.filter(m => m.bundled).map(m => `content/models/${m.hfPath}/${m.onnxFile}`), [modelPath]);
});

test('both builds and the release script reject a Git LFS pointer before any changes', t => {
  const { dir, file } = isolated(t);
  const scripts = join(dir, 'scripts');
  mkdirSync(scripts);
  mkdirSync(join(dir, 'src/ui'), { recursive: true });
  for (const input of ['manifest.json', 'src/ui/dialogs.json']) {
    copyFileSync(join(root, input), join(dir, input));
  }
  for (const name of ['build.js', 'dialog-assets.js', 'polyfill-banner.js', 'bundled-model.js', 'package-xpi.js', 'release.js']) {
    copyFileSync(join(root, 'scripts', name), join(scripts, name));
  }
  writeFileSync(file, 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '1'.repeat(64) + '\nsize 137296292\n');
  for (const args of [['scripts/build.js'], ['scripts/build.js', '--dev'], ['scripts/release.js']]) {
    // Restrict PATH so a regression cannot launch the version bump tool.
    const run = spawnSync(process.execPath, args, {
      cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: scripts, NODE_PATH: join(root, 'node_modules') },
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /Git LFS pointer.*git lfs pull/);
    assert.doesNotMatch(run.stdout, /Version bump/);
    assert.equal(existsSync(join(dir, 'build')), false);
    assert.equal(existsSync(join(dir, 'build-dev')), false);
  }
});

test('missing, short and same-size corrupt models all fail verification', async t => {
  const { dir, file } = isolated(t);
  await assert.rejects(verifyBundledModel(dir), /missing file/);
  writeFileSync(file, 'partial download');
  await assert.rejects(verifyBundledModel(dir), /expected 137296292 bytes/);
  truncateSync(file, 137296292);
  await assert.rejects(verifyBundledModel(dir), /SHA-256 mismatch/);
});
