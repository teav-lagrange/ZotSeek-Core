import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const { createXpi, writeArchive } = require('../scripts/package-xpi.js');

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zotseek-xpi-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const build = join(root, 'build');
  const xpi = join(root, 'zotseek-1.0.0.xpi');
  mkdirSync(build);
  return { root, build, xpi };
}

test('XPI files use relative ZIP paths and DEFLATE compression', async t => {
  const { build, xpi } = fixture(t);
  const name = 'content/scripts/index.js';
  const data = Buffer.from('ZotSeek test data\n'.repeat(1000));
  mkdirSync(join(build, 'content', 'scripts'), { recursive: true });
  writeFileSync(join(build, name), data);
  writeFileSync(xpi, 'old');
  await writeArchive(build, xpi);

  // Only inspect the first local header. CI compares the whole XPI with build/.
  const zip = readFileSync(xpi);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt16LE(8), 8);
  const endName = 30 + zip.readUInt16LE(26);
  assert.equal(zip.toString('utf8', 30, endName), name);
  assert.ok(zip.length < data.length);
  assert.deepEqual(inflateRawSync(zip.subarray(endName + zip.readUInt16LE(28))), data);
});

test('packaging rejects links and preserves the last good XPI', async t => {
  const { root, build, xpi } = fixture(t);
  writeFileSync(xpi, 'previous XPI');
  symlinkSync(root, join(build, 'external'), 'junction');
  await assert.rejects(writeArchive(build, xpi), /Unsupported build entry: external/);
  assert.equal(readFileSync(xpi, 'utf8'), 'previous XPI');
});

test('a failed final rename cleans up the staged archive', async t => {
  const { root, build, xpi } = fixture(t);
  writeFileSync(join(build, 'manifest.json'), '{}');
  mkdirSync(xpi);
  writeFileSync(join(xpi, 'keep'), 'unchanged');
  await assert.rejects(writeArchive(build, xpi), { syscall: 'rename' });
  assert.equal(readFileSync(join(xpi, 'keep'), 'utf8'), 'unchanged');
  assert.deepEqual(readdirSync(root).sort(), ['build', 'zotseek-1.0.0.xpi']);
});

test('a stale manifest or empty entry point cannot replace an XPI', async t => {
  const { root, build, xpi } = fixture(t);
  const manifest = JSON.stringify({ version: '1.0.0' });
  writeFileSync(xpi, 'old');
  writeFileSync(join(root, 'manifest.json'), manifest);
  writeFileSync(join(build, 'manifest.json'), '{}');
  await assert.rejects(createXpi(root, '1.0.0'), /Stale production manifest/);
  writeFileSync(join(build, 'manifest.json'), manifest);
  writeFileSync(join(build, 'bootstrap.js'), '');
  await assert.rejects(createXpi(root, '1.0.0'), /Invalid production file: bootstrap.js/);
  assert.equal(readFileSync(xpi, 'utf8'), 'old');
});
