const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { stat, readFile } = require('node:fs/promises');
const { join } = require('node:path');

// Pinned to the tracked Git LFS object. Source archives can build without a .git directory.
const modelPath = 'content/models/Xenova/nomic-embed-text-v1.5/onnx/model_quantized.onnx';
const bytes = 137296292;
const sha256 = 'b4342336debaea79de872370664b0aaeb67dea4605513d00ee236ea871a81f27';

async function verifyBundledModel(root) {
  const file = join(root, modelPath);
  const fail = reason => {
    throw new Error(`Invalid bundled ONNX model (${reason}) at ${file}. Run "git lfs pull" in ZotSeek-Core and rebuild.`);
  };
  const info = await stat(file).catch(error => {
    if (error.code === 'ENOENT') fail('missing file');
    throw error;
  });
  if (!info.isFile()) fail('expected a file');
  if (info.size !== bytes) {
    if (info.size < 1024 && (await readFile(file, 'utf8')).startsWith('version https://git-lfs.github.com/spec/')) {
      fail('Git LFS pointer');
    }
    fail(`expected ${bytes} bytes, got ${info.size}`);
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== sha256) fail('SHA-256 mismatch');
}

module.exports = { verifyBundledModel, modelPath };
