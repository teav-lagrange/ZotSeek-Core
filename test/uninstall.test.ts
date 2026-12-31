import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync('bootstrap.js', 'utf8');
const owned = ['zotseek.searchHistory', 'zotseek.serverModels', 'zotseek.mcpServer.enabled',
  'zotseek.bulkIndex.pendingScope', 'extensions.zotero.zotseek.test'];
const others = ['zotseekExtra.setting', 'extensions.zotero.zotseekExtra.test',
  'extensions.zotero.httpServer.localAPI.enabled', 'unrelated.searchHistory'];

function fixture(failure?: 'files' | 'preference') {
  const values = new Map([...owned, ...others].map(k => [k, 'synthetic-private-value']));
  const files: string[] = [];
  const logs: string[] = [];
  const log = (msg: unknown) => logs.push(String(msg));
  const scope = {
    ADDON_UNINSTALL: 6,
    ZotSeekIndex: { showLifecycleNotice: log, async removeOwnedIndex() {
      await scope.IOUtils.remove('owned');
    } },
    Zotero: { DataDirectory: { dir: 'fixture' }, debug: log, logError: log },
    PathUtils: { join: (...parts: string[]) => parts.join('/') },
    IOUtils: { async remove(path: string) {
      if (failure === 'files') throw Error('unavailable');
      files.push(path);
    } },
    Services: { prefs: {
      getChildList: (prefix: string) => [...values.keys()].filter(k => k.startsWith(prefix)),
      prefHasUserValue: (key: string) => values.has(key),
      clearUserPref(key: string) {
        if (failure === 'preference' && key === owned[0]) throw Error(values.get(key));
        values.delete(key);
      },
    } },
  };
  const uninstall = runInNewContext(source + '\nuninstall', scope);
  return { values, files, logs, run: (reason: number) => uninstall({}, reason) };
}

test('uninstall clears both ZotSeek namespaces and calls the guarded index cleanup', async () => {
  const f = fixture();
  await f.run(6);
  assert.deepEqual([...f.values.keys()], others);
  assert.deepEqual(f.files, ['owned']);
  assert.doesNotMatch(f.logs.join(' '), /synthetic-private-value/);
});

test('disable, upgrade and downgrade preserve the index and all settings', async () => {
  const f = fixture();
  for (const reason of [4, 7, 8]) await f.run(reason);
  assert.deepEqual([...f.values.keys()], [...owned, ...others]);
  assert.deepEqual(f.files, []);
});

test('a file or preference failure cannot prevent independent uninstall cleanup', async () => {
  const disk = fixture('files');
  await disk.run(6);
  assert.deepEqual([...disk.values.keys()], others);
  const pref = fixture('preference');
  await pref.run(6);
  assert.deepEqual([...pref.values.keys()], [owned[0], ...others]);
  assert.equal(pref.files.length, 1);
  assert.doesNotMatch(pref.logs.join(' '), /synthetic-private-value/);
});

test('uninstall reports partial cleanup distinctly for the preferences and index', async () => {
  const disk = fixture('files');
  await disk.run(6);
  assert.match(disk.logs.join(' '), /preferences cleared/i);
  assert.match(disk.logs.join(' '), /index cleanup incomplete/i);
  const pref = fixture('preference');
  await pref.run(6);
  assert.match(pref.logs.join(' '), /preference cleanup incomplete/i);
  assert.match(pref.logs.join(' '), /index cleanup complete\b/i);
});
