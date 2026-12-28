const fs = require('node:fs');
const path = require('node:path');
const dialogs = require('../src/ui/dialogs.json');

function dialogDirectory(buildDir, version) {
  if (!/^[0-9][0-9A-Za-z.+-]*$/.test(version)) throw new Error('Invalid dialog version');
  return path.join(buildDir, 'content/dialogs', version);
}

// Only touch generated files. A reused build must not ship the previous
// release's windows, including the flat layout used through alpha-3.
function stageDialogs(buildDir, version) {
  const dir = dialogDirectory(buildDir, version);
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [view, script] of Object.entries(dialogs)) {
    fs.renameSync(path.join(buildDir, 'content', view + '.xhtml'), path.join(dir, view + '.xhtml'));
    fs.rmSync(path.join(buildDir, 'content/scripts', script + '.js'), { force: true });
  }
}

function verifyDialogs(buildDir, version) {
  const dir = dialogDirectory(buildDir, version);
  const versions = fs.readdirSync(path.dirname(dir));
  if (versions.length !== 1 || versions[0] !== version) throw new Error('Stale dialog build');
  for (const [view, script] of Object.entries(dialogs)) {
    const markup = fs.readFileSync(path.join(dir, view + '.xhtml'), 'utf8');
    const file = script + '.js';
    const info = fs.statSync(path.join(dir, file));
    if (!markup.includes(`src="${file}"`) || !info.isFile() || !info.size ||
        fs.existsSync(path.join(buildDir, 'content', view + '.xhtml')) ||
        fs.existsSync(path.join(buildDir, 'content/scripts', file))) {
      throw new Error('Invalid or stale dialog assets for ' + view);
    }
  }
}

module.exports = { dialogs, dialogDirectory, stageDialogs, verifyDialogs };
