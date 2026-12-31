import { barrier, fixture } from './helpers/store-shutdown';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { removeOwnedIndex } from '../src/core/index-schema';
import { VectorStoreSQLite, type PaperEmbedding } from '../src/core/vector-store-sqlite';

const row: PaperEmbedding = {
  libraryKey: 'user', itemKey: 'TEST2345', title: 'Field survey', chunkIndex: 0,
  textSource: 'summary', embedding: [1, 0], modelId: 'm', indexedAt: '2026-01-01', contentHash: 'first',
};

test('ordinary close permits reopening, shutdown permanently retires only that instance', async t => {
  const { store, path, connections, attached } = fixture(t);
  await store.putBatch([row]);
  await store.close();
  assert.equal(attached(), false);
  await store.init();
  assert.equal(store.isReady(), true);
  assert.equal(connections.length, 1);
  const stop = store.shutdown();
  assert.equal(store.isReady(), false);
  assert.equal(store.shutdown(), stop);
  await stop;
  assert.equal(attached(), false);
  assert.ok(existsSync(path));

  const replacement = new VectorStoreSQLite();
  await replacement.init();
  await connections[0]();
  await assert.rejects(store.clear(), /shut down/);
  await store.close();
  assert.equal(await replacement.getCount(), 1);
  await replacement.shutdown();
  await removeOwnedIndex();
  assert.equal(existsSync(path), false);
  for (const reconnect of connections) await reconnect();
  await assert.rejects(store.init(), /shut down/);
  await assert.rejects(store.getAllCached(), /shut down/);
  await assert.rejects(store.put(row), /shut down/);
  await assert.rejects(store.putBatch([row]), /shut down/);
  await assert.rejects(store.setMetadata('indexingMode', 'full'), /shut down/);
  assert.equal(attached(), false);
  assert.equal(existsSync(path), false);
});

test('shutdown during the initial path check prevents a late ATTACH from creating the file', async t => {
  const { store, hooks, path, attached } = fixture(t);
  const check = barrier();
  hooks.exists = check.wait;
  const opening = store.init();
  const writer = store.putBatch([row]);
  await check.entered;
  const stop = store.shutdown();
  check.release();
  await Promise.all([assert.rejects(opening, /shut down/), assert.rejects(writer, /shut down/), stop]);
  assert.equal(attached(), false);
  assert.equal(existsSync(path), false);
});

test('shutdown before publishing an import leaves only the original v10 file', async t => {
  const { store, hooks, db, dir, path, attached } = fixture(t);
  // Give the disposable database the v10 layout accepted by the importer.
  await store.putBatch([row]);
  db.exec(`ALTER TABLE zotseek.chunks DROP COLUMN attachment_key;
    DELETE FROM zotseek.metadata WHERE key='schema_owner';
    UPDATE zotseek.metadata SET value='10' WHERE key='schema_version'`);
  await store.close();
  const legacy = join(dir, 'zotseek.sqlite');
  renameSync(path, legacy);
  const before = readFileSync(legacy);
  const copying = barrier();
  hooks.commit = copying.wait;
  const opening = store.init();
  await copying.entered;
  const stop = store.shutdown();
  copying.release();
  await Promise.all([assert.rejects(opening, /shut down/), stop]);
  assert.equal(attached(), false);
  assert.deepEqual(readdirSync(dir), ['zotseek.sqlite']);
  assert.deepEqual(readFileSync(legacy), before);
});

test('shutdown during initial schema creation waits for a valid removable database', async t => {
  const { store, hooks, path, attached } = fixture(t);
  const creating = barrier();
  hooks.commit = creating.wait;
  const opening = store.init();
  await creating.entered;
  const stop = store.shutdown();
  await assert.rejects(store.init(), /shut down/);
  assert.equal(attached(), true);
  creating.release();
  await Promise.all([assert.rejects(opening, /shut down/), stop]);
  assert.equal(attached(), false);
  await removeOwnedIndex();
  assert.equal(existsSync(path), false);
});

test('an in-flight reconnect cannot attach after shutdown and the hook remains safe', async t => {
  const { db, store, hooks, connections, attached } = fixture(t);
  await store.init();
  db.exec('DETACH DATABASE zotseek');
  const check = barrier();
  hooks.exists = check.wait;
  const reconnect = connections[0]();
  await check.entered;
  const stop = store.shutdown();
  check.release();
  await Promise.all([reconnect, stop]);
  await connections[0]();
  assert.equal(attached(), false);
});

for (const state of ['queued', 'commit', 'rollback']) {
  test('shutdown honors the transaction boundary during ' + state, async t => {
    const { store, hooks, attached } = fixture(t);
    await store.putBatch([row]);
    const gate = barrier();
    if (state === 'queued') hooks.queued = gate.wait;
    else hooks.commit = async () => {
      await gate.wait();
      if (state === 'rollback') throw Error('forced rollback');
    };
    const writing = store.putBatch([{ ...row, itemKey: 'NEXT2345' }]);
    await gate.entered;
    const stop = store.shutdown();
    await assert.rejects(store.deleteItem('user', row.itemKey), /shut down/);
    assert.equal(attached(), true);
    gate.release();
    if (state === 'commit') await writing;
    else await assert.rejects(writing, state === 'queued' ? /shut down/ : /forced rollback/);
    await stop;
    assert.equal(attached(), false);
    const next = new VectorStoreSQLite();
    await next.init();
    assert.equal(await next.getCount(), state === 'commit' ? 2 : 1);
    await next.shutdown();
  });
}

for (const boundary of ['COMMIT', 'ROLLBACK']) {
  test(`shutdown reports a refused detach even if an external transaction later does ${boundary}`, async t => {
    const { db, store, path, attached } = fixture(t);
    await store.putBatch([row]);
    const database = () => db.prepare('PRAGMA database_list').all().find(entry => entry.name === 'zotseek');
    assert.equal(database()?.file, path);
    assert.equal(await store.getMetadata('schema_owner'), 'zotseek-core');
    db.exec("BEGIN; INSERT INTO zotseek.metadata VALUES ('external', 'pending')");
    await assert.rejects(store.shutdown(), /detach/);
    assert.equal(database()?.file, path);
    await assert.rejects(removeOwnedIndex(), /attached/);
    assert.equal(existsSync(path), true);
    db.exec(boundary);
    assert.equal(database()?.file, path);
    assert.equal(db.prepare("SELECT value FROM zotseek.metadata WHERE key='external'").all()[0]?.value,
      boundary === 'COMMIT' ? 'pending' : undefined);
    await assert.rejects(store.shutdown(), /detach/);
    assert.equal(attached(), true);
  });
}

test('shutdown distinguishes an unverifiable detach from a verified release', async t => {
  const { store, hooks, attached } = fixture(t);
  await store.putBatch([row]);
  hooks.beforeQuery = async sql => {
    if (sql === 'PRAGMA database_list') throw Error('cannot inspect connection');
  };
  await assert.rejects(store.shutdown(), /verify/);
  assert.equal(attached(), true);
});
