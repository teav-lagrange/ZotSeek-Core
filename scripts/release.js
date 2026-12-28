const fs = require('fs');
const path = require('path');
const { createWriteStream } = require('fs');
const archiver = require('archiver');
const { verifyBundledModel } = require('./bundled-model');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const buildDir = path.resolve(rootDir, 'build');
const manifestPath = path.resolve(rootDir, 'manifest.json');
const updateJsonPath = path.resolve(rootDir, 'update.json');

/** Keep both update URLs on the placeholder host for manual installations. */
function generateUpdateJson(version) {
  // Read the compatibility gate from manifest.json rather than hardcoding it.
  // The update manifest has its own gate, and it is what decides whether an
  // update is offered at all: if it lags behind the manifest, users on a new
  // Zotero major stay disabled and never receive the build that fixes them.
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const { id, update_url, strict_min_version, strict_max_version } = manifest.applications.zotero;
  const feed = new URL(update_url);
  if (feed.protocol !== 'https:' || !feed.hostname.endsWith('.invalid')) {
    throw new Error('ZotSeek-Core requires an HTTPS update placeholder under .invalid.');
  }

  const updateJson = {
    addons: {
      [id]: {
        updates: [
          {
            version,
            update_link: `${feed.origin}/releases/download/v${version}/zotseek-${version}.xpi`,
            applications: {
              zotero: {
                strict_min_version,
                strict_max_version
              }
            }
          }
        ]
      }
    }
  };

  fs.writeFileSync(updateJsonPath, JSON.stringify(updateJson, null, 2) + '\n');
  console.log(`Generated update.json for v${version}`);
}

/**
 * Sync version to manifest.json (bumpp updates package.json, we sync to manifest)
 */
function syncManifestVersion(version) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.version = version;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Updated manifest.json to v${version}`);
}

/**
 * Create XPI package
 */
async function createXpi(version) {
  await verifyBundledModel(buildDir);
  const xpiName = `zotseek-${version}.xpi`;
  const xpiPath = path.resolve(rootDir, xpiName);

  console.log(`\nPackaging ${xpiName}...`);

  await new Promise((resolve, reject) => {
    const output = createWriteStream(xpiPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    output.on('close', () => {
      console.log(`Created ${xpiName} (${(archive.pointer() / 1024 / 1024).toFixed(2)} MB)`);
      resolve();
    });

    archive.on('error', reject);
    archive.pipe(output);
    archive.directory(buildDir, false);
    archive.finalize();
  });

  return xpiPath;
}

async function release() {
  await verifyBundledModel(rootDir);
  console.log('ZotSeek Release\n');

  // Step 1: Run bumpp to get new version. Interactive by default; pass an
  // explicit version as the first argument to run unattended, e.g.
  //   node scripts/release.js 1.19.0
  console.log('Step 1: Version bump\n');
  const requestedVersion = process.argv[2];
  const bumppArgs = requestedVersion
    ? [requestedVersion, '--yes', '--no-commit', '--no-tag', '--no-push']
    : ['--no-commit', '--no-tag', '--no-push'];
  const bumppResult = spawnSync('npx', ['bumpp', ...bumppArgs], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: true
  });

  if (bumppResult.status !== 0) {
    console.error('Version bump cancelled or failed');
    process.exit(1);
  }

  // Read the new version from package.json (bumpp updated it)
  const pkg = JSON.parse(fs.readFileSync(path.resolve(rootDir, 'package.json'), 'utf8'));
  const version = pkg.version;

  // Step 2: Sync manifest.json and generate update.json
  console.log('\nStep 2: Sync version files\n');
  syncManifestVersion(version);
  generateUpdateJson(version);

  // Step 3: Build
  console.log('\nStep 3: Build\n');
  const buildResult = spawnSync('npm', ['run', 'build'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: true
  });

  if (buildResult.status !== 0) {
    console.error('Build failed');
    process.exit(1);
  }

  // Step 4: Package XPI
  console.log('\nStep 4: Package XPI');
  const xpiPath = await createXpi(version);

  // Summary
  console.log('\n' + '='.repeat(50));
  console.log(`Release v${version} ready!`);
  console.log('='.repeat(50));
  console.log('\nFiles updated:');
  console.log(`  - package.json (v${version})`);
  console.log(`  - manifest.json (v${version})`);
  console.log(`  - update.json (v${version})`);
  console.log(`  - ${path.basename(xpiPath)}`);
  console.log('\nNext steps:');
  console.log('  1. Review the changes: git diff');
  console.log('  2. Commit: git add -A && git commit -m "Release v' + version + '"');
  console.log('  3. Tag: git tag v' + version);
  console.log('  4. Push: git push && git push --tags');
  console.log('  5. Create GitHub release and upload the XPI');
}

if (process.argv.includes('--manifest-only')) {
  generateUpdateJson(require('../package.json').version);
} else release().catch(err => {
  console.error('Release failed:', err);
  process.exit(1);
});
