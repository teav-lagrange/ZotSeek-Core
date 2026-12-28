const { createWriteStream } = require('node:fs');
const { mkdtemp, readdir, readFile, rename, rm, stat } = require('node:fs/promises');
const { basename, dirname, join } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { ZipFile } = require('yazl');
const { verifyBundledModel } = require('./bundled-model');

async function listFiles(dir, prefix = '') {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = prefix + entry.name;
    // ZIP paths use forward slashes. Never follow links outside the build.
    if (entry.name.includes('\\')) throw new Error('Invalid ZIP path: ' + name);
    if (entry.isDirectory()) files.push(...await listFiles(join(dir, entry.name), name + '/'));
    else if (entry.isFile()) files.push(name);
    else throw new Error('Unsupported build entry: ' + name);
  }
  return files;
}

async function writeArchive(buildDir, xpiPath) {
  const files = await listFiles(buildDir);
  // Finish and close the stream before replacing an existing XPI on the same volume.
  const staging = await mkdtemp(join(dirname(xpiPath), '.zotseek-xpi-'));
  const tempFile = join(staging, 'package.zip');
  try {
    const zip = new ZipFile();
    zip.on('error', error => zip.outputStream.destroy(error));
    const done = pipeline(zip.outputStream, createWriteStream(tempFile, { flags: 'wx' }));
    try {
      for (const name of files.sort()) {
        zip.addFile(join(buildDir, name), name, { compressionLevel: 9 });
      }
      zip.end();
    } catch (error) {
      zip.outputStream.destroy(error);
    }
    await done;
    await rename(tempFile, xpiPath);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function createXpi(rootDir, version) {
  const buildDir = join(rootDir, 'build');
  const manifest = await readFile(join(rootDir, 'manifest.json'), 'utf8');
  if (JSON.parse(manifest).version !== version ||
      await readFile(join(buildDir, 'manifest.json'), 'utf8') !== manifest) {
    throw new Error('Stale production manifest. Check versions and rebuild.');
  }
  for (const name of [
    'bootstrap.js', 'prefs.js', 'content/scripts/index.js',
    'content/scripts/embedding-worker.js', 'content/scripts/search-dialog-vtable.js',
    'content/scripts/similar-documents-dialog.js', 'content/scripts/collection-export-dialog.js',
    ...['en-US', 'fr-FR', 'zh-CN'].flatMap(locale => [
      `locale/${locale}/zotseek.ftl`, `locale/${locale}/zotseek-menu.ftl`,
    ]),
    'content/wasm/ort-wasm-simd-threaded.jsep.mjs', 'content/wasm/ort-wasm-simd-threaded.jsep.wasm',
  ]) {
    const info = await stat(join(buildDir, name));
    if (!info.isFile() || !info.size) throw new Error('Invalid production file: ' + name);
  }
  await verifyBundledModel(buildDir);
  const xpiPath = join(rootDir, 'zotseek-' + version + '.xpi');
  await writeArchive(buildDir, xpiPath);
  console.log('Created ' + basename(xpiPath) + ' (' + (await stat(xpiPath)).size + ' bytes)');
  return xpiPath;
}

module.exports = { createXpi, writeArchive };

if (require.main === module) {
  createXpi(join(__dirname, '..'), require('../package.json').version).catch(error => {
    console.error('Packaging failed:', error);
    process.exitCode = 1;
  });
}
