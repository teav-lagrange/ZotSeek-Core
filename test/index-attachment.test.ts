import { barrier, fixture } from './helpers/store-shutdown';
import { sqlite } from './helpers/sqlite-db';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { IndexingEngine } from '../src/core/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import { SearchEngine } from '../src/core/search-engine';
import { HybridSearchEngine } from '../src/core/hybrid-search';
import { createSearchService } from '../src/core/search-service';
import { VectorStoreSQLite, type PaperEmbedding } from '../src/core/vector-store-sqlite';

function article(itemKey: string): PaperEmbedding {
  return {
    libraryKey: 'user', itemKey, title: itemKey, chunkIndex: 0, textSource: 'summary',
    embedding: [1, 0], modelId: getActiveModelId(), indexedAt: '2026-01-01', contentHash: itemKey,
  };
}

async function setup(t: TestContext) {
  const f = fixture(t);
  const { store, z } = f;
  const [a, b, c] = ['AAAA1111', 'BBBB2222', 'CCCC3333'].map(article);
  const keys = [a.itemKey, b.itemKey, c.itemKey];
  z.Libraries.userLibraryID = 1;
  z.Items.getIDFromLibraryAndKey = (_: number, key: string) => keys.indexOf(key) + 1;
  z.Prefs.set('zotseek.excludeBooks', false);
  await store.putBatch([a, b]);
  const peer = new VectorStoreSQLite();
  await peer.init();
  const status = async (reader = store) => {
    const rows = await reader.getIndexStatusByIdentity([a]);
    assert.equal(rows.get('user|' + a.itemKey)?.chunkCount, 1);
  };
  const writes = async (writer = store) => {
    await writer.putBatch([c]);
    assert.ok(await writer.deleteItem('user', a.itemKey));
    // A second SQLite connection must see the writes without closing the first.
    const disk = new sqlite.DatabaseSync(f.path);
    try {
      assert.deepEqual(disk.prepare('SELECT item_key FROM items ORDER BY item_key').all()
        .map(row => row.item_key), [b.itemKey, c.itemKey]);
      assert.equal(disk.prepare('PRAGMA quick_check').all()[0].quick_check, 'ok');
    } finally { disk.close(); }
  };
  return { ...f, peer, status, writes };
}

for (const read of ['none', 'status', 'statistics', 'repair count', 'failure']) {
  test('#195 replacement with ' + read, async t => {
    const { store, peer, hooks, attached, connections, dir, status, writes } = await setup(t);
    const paused = barrier();
    const engine = new IndexingEngine();
    hooks.beforeMove = async () => {
      await paused.wait();
      if (read === 'failure') throw Error('move failed');
    };
    const compacting = engine.compact(store);
    await paused.entered;
    const pending: Promise<unknown>[] = [];
    if (read === 'status' || read === 'failure') pending.push(status(), status(peer));
    if (read === 'statistics' || read === 'failure') {
      pending.push(peer.getStats().then(stats => assert.equal(stats.totalChunks, 2)));
    }
    if (read === 'repair count') {
      pending.push(peer.countIndexedItems(getActiveModelId(), true).then(n => assert.equal(n, 2)));
    }
    if (read !== 'none') await Promise.all(connections.map(reconnect => reconnect()));
    await setImmediate();
    assert.equal(attached(), false, 'no path may reopen the old file before the move');
    paused.release();
    if (read === 'failure') {
      await assert.rejects(compacting, /move failed/);
      hooks.beforeMove = undefined;
    } else await compacting;
    await Promise.all(pending);
    assert.ok(attached());
    assert.equal(readdirSync(dir).some(name => name.endsWith('.compact')), false);
    await writes();
    if (read === 'failure') await engine.compact(store);
  });
}

test('#195 wait for a submitted statement and let a queued search finish', async t => {
  const { store, peer, hooks, status, writes } = await setup(t);
  const reading = barrier();
  let moving = false;
  hooks.beforeQuery = async sql => {
    if (sql.includes('AS wanted')) await reading.wait();
  };
  hooks.beforeMove = async () => { moving = true; };
  const pending = status(peer);
  await reading.entered;
  const compacting = new IndexingEngine().compact(store);
  const search = new SearchEngine({
    isReady: () => true, init: async () => {},
    embedQuery: async () => ({ embedding: [1, 0], modelId: getActiveModelId(), processingTimeMs: 1 }),
  }, peer);
  const api = createSearchService(new HybridSearchEngine(search), search);
  const results = api.search('survey');
  await setImmediate();
  assert.equal(moving, false);
  reading.release();
  await Promise.all([pending, compacting]);
  assert.ok(moving);
  assert.deepEqual((await results).map(row => row.itemKey).sort(), ['AAAA1111', 'BBBB2222']);
  await writes();
});

test('#196 concurrent stores and the reconnect hook share one ATTACH; sequential reads still work', async t => {
  const { store, peer, db, hooks, connections, status, writes } = await setup(t);
  let attempts = 0;
  hooks.beforeQuery = async sql => {
    if (sql.startsWith('ATTACH')) attempts++;
    // Reentrant onConnect: the probe cannot wait for itself.
    if (sql === 'PRAGMA database_list') await connections[0]();
  };
  db.exec('DETACH DATABASE zotseek');
  await Promise.all([status(), status(peer), status()]);
  assert.equal(attempts, 1);
  db.exec('DETACH DATABASE zotseek');
  await Promise.all([connections[1](), status(), status(peer), status()]);
  assert.equal(attempts, 2);
  db.exec('DETACH DATABASE zotseek');
  for (const reader of [peer, store, peer]) await status(reader);
  assert.equal(attempts, 3);
  await writes();
});

test('#196 failed recovery reaches every reader, spares the hook and can be retried', async t => {
  const { db, hooks, connections, attached, peer, status, writes } = await setup(t);
  const error = Error('forced failure');
  let attempts = 0;
  hooks.exists = async () => { attempts++; throw error; };
  db.exec('DETACH DATABASE zotseek');
  const recovery = connections[0]();
  const waiting = [status(), status(peer), status(), peer.getStats(),
    peer.isIndexedByIdentity('user', 'AAAA1111'), peer.getChunkCountByIdentity('user', 'AAAA1111')];
  await Promise.all([recovery, ...waiting.map(reading => assert.rejects(reading, e => e === error))]);
  assert.equal(attempts, 1);
  assert.equal(attached(), false);
  hooks.exists = undefined;
  await status(peer);
  await writes();
});

for (const count of [1, 3]) for (const inTransaction of [true, false]) {
  test(`#196 late detach, ${count} readers, active transaction: ${inTransaction}`, async t => {
    const { store, peer, z, attached, status, writes } = await setup(t);
    await store.shutdown();
    assert.equal(attached(), false);
    async function read() {
      assert.equal(z.DB.inTransaction(), inTransaction);
      await Promise.all(Array.from({ length: count }, () => status(peer)));
    }
    if (inTransaction) await z.DB.executeTransaction(read);
    else await read();
    await status(peer);
    await writes(peer);
  });
}

test('#196 refuse a different file using our schema name, even if its layout is valid', async t => {
  const { db, path, peer, store, status, connections, writes } = await setup(t);
  const foreign = path + '.other';
  db.prepare('VACUUM zotseek INTO ?').all(foreign);
  db.exec('DETACH DATABASE zotseek');
  db.prepare('ATTACH DATABASE ? AS zotseek').all(foreign);
  const mounted = () => db.prepare('PRAGMA database_list').all().find(r => r.name === 'zotseek')?.file;
  const before = readFileSync(foreign);
  await store.shutdown();
  assert.equal(mounted(), foreign);
  await connections[1]();
  const rejected = /Another index is attached/;
  await assert.rejects(status(peer), rejected);
  await assert.rejects(peer.getStats(), rejected);
  await assert.rejects(peer.putBatch([article('DDDD4444')]), rejected);
  await assert.rejects(peer.compactDatabase(), rejected);
  await assert.rejects(new VectorStoreSQLite().init(), rejected);
  assert.equal(mounted(), foreign);
  assert.deepEqual(readFileSync(foreign), before);
  db.exec('DETACH DATABASE zotseek');
  await status(peer);
  await writes(peer);
});

function changeOwner(path: string, owner: string | null) {
  const file = new sqlite.DatabaseSync(path);
  try {
    if (owner === null) file.exec("DELETE FROM metadata WHERE key='schema_owner'");
    else file.prepare("INSERT OR REPLACE INTO metadata VALUES ('schema_owner', ?)").all(owner);
  } finally { file.close(); }
}

for (const operation of ['status', 'metadata']) for (const valid of [false, true]) {
  test(`#196 ${operation} waits for a new connection before BEGIN, valid index: ${valid}`, async t => {
    const { z, db, path, hooks, connections, store, status, attached } = await setup(t);
    // Both the admitted statement and a host transaction await the same open.
    // Zotero.DB.inTransaction() is already true in onConnect, before SQL BEGIN.
    const opening = barrier();
    hooks.beforeBegin = opening.wait;
    let host: Promise<void> | undefined;
    let before: Buffer | undefined;
    hooks.beforeQuery = async sql => {
      if (!sql.includes(operation === 'status' ? 'AS wanted' : 'INSERT OR REPLACE INTO zotseek.metadata')) return;
      hooks.beforeQuery = undefined;
      db.exec('DETACH DATABASE zotseek');
      if (!valid) changeOwner(path, 'other');
      before = readFileSync(path);
      host = z.DB.executeTransaction(async () => { db.exec('CREATE TABLE main.host_work(id)'); });
      await opening.entered;
      try {
        assert.ok(z.DB.inTransaction());
        for (const reconnect of connections) await reconnect();
      } finally {
        opening.release();
      }
    };
    const pending = operation === 'status' ? status() : store.setMetadata('indexingMode', 'full');
    if (valid) await pending;
    else await assert.rejects(pending, /no such table|Incompatible/);
    assert.ok(host);
    await host;
    assert.deepEqual(db.prepare('SELECT * FROM main.host_work').all(), []);
    assert.equal(attached(), valid);
    if (!valid) {
      assert.deepEqual(readFileSync(path), before);
      changeOwner(path, 'zotseek-core');
      await status();
    } else if (operation === 'metadata') {
      assert.equal(await store.getMetadata('indexingMode'), 'full');
    }
  });
}

test('#196 onConnect leaves an active host transaction free to commit and release the index', async t => {
  const { z, db, path, connections, status, attached } = await setup(t);
  db.exec('DETACH DATABASE zotseek');
  changeOwner(path, 'other');
  const before = readFileSync(path);
  await z.DB.executeTransaction(async () => {
    await connections[0]();
    assert.ok(attached(), 'SQLite holds the file until the real transaction ends');
    await assert.rejects(status(), /Incompatible/);
    db.exec('CREATE TABLE main.host_work(id)');
  });
  await setImmediate();
  assert.deepEqual(db.prepare('SELECT * FROM main.host_work').all(), []);
  assert.equal(attached(), false);
  assert.deepEqual(readFileSync(path), before);
});

for (const owner of ['other', null]) {
  test(`#196 reject a reattached file with owner ${owner} across stores until validated`, async t => {
    const { z, db, path, peer, store, status, writes, attached } = await setup(t);
    db.exec('DETACH DATABASE zotseek');
    changeOwner(path, owner);
    const before = readFileSync(path);
    const incompatible = /Incompatible zotseek-core.sqlite/;
    const transaction = z.DB.executeTransaction(async () => {
      await assert.rejects(status(), incompatible);
      // SQLite cannot DETACH the file while this transaction holds it.
      assert.ok(attached());
      await assert.rejects(status(peer), incompatible);
      await assert.rejects(peer.setMetadata('indexingMode', 'full'), incompatible);
      if (!owner) throw Error('roll back');
    });
    if (owner) await transaction;
    else await assert.rejects(transaction, /roll back/);
    await setImmediate();
    assert.equal(attached(), false, 'release the rejected file even without a new access');
    await Promise.all([status(), status(peer), peer.putBatch([article('DDDD4444')])]
      .map(operation => assert.rejects(operation, incompatible)));
    await assert.rejects(store.deleteItem('user', 'AAAA1111'), incompatible);
    assert.equal(attached(), false);
    assert.deepEqual(readFileSync(path), before);
    changeOwner(path, 'zotseek-core');
    await Promise.all([status(), status(peer)]);
    await writes(peer);
  });
}

test('#196 a queued transaction cannot write through a later rejection', async t => {
  const { db, path, peer, store, status, hooks, attached } = await setup(t);
  const queue = barrier();
  hooks.queued = queue.wait;
  const writing = store.putBatch([article('DDDD4444')]);
  await queue.entered;
  db.exec('DETACH DATABASE zotseek');
  changeOwner(path, 'other');
  const before = readFileSync(path);
  hooks.beforeQuery = async sql => {
    if (sql.startsWith('DETACH')) throw Error('forced detach failure');
  };
  await assert.rejects(status(peer), /Incompatible/);
  assert.ok(attached());
  queue.release();
  await assert.rejects(writing, /Incompatible/);
  await assert.rejects(store.compactDatabase(), /Incompatible/);
  await assert.rejects(new VectorStoreSQLite().init(), /Incompatible/);
  assert.deepEqual(readFileSync(path), before);
  hooks.beforeQuery = undefined;
  await assert.rejects(status(), /Incompatible/);
  assert.equal(attached(), false);
  assert.deepEqual(readFileSync(path), before);
});
