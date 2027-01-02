import { barrier, fixture } from './helpers/store-shutdown';
import { sqlite } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { indexGeneration } from '../src/core/index-revision';
import { getActiveModelId } from '../src/core/model-registry';
import { VectorStoreSQLite, type PaperEmbedding } from '../src/core/vector-store-sqlite';

// Forced v33 schedule for #217. Zotero has not been observed to trigger it.
for (const scenario of ['survivor', 'wrong owner', 'both closed']) {
  test('#217 shared attachment check during shutdown, ' + scenario, { timeout: 3000 }, async t => {
    const { db, store, path, attached, hooks } = fixture(t);
    const row: PaperEmbedding = {
      libraryKey: 'user', itemKey: 'FIRST001', title: 'First', textSource: 'summary',
      chunkIndex: 0, embedding: [1, 0], modelId: getActiveModelId(),
      indexedAt: '2027-01-02T00:00:00Z', contentHash: 'first',
    };
    const peer = new VectorStoreSQLite();
    await store.putBatch([row]);
    await peer.init();
    const read = (reader: VectorStoreSQLite) => reader.isIndexedByIdentity('user', row.itemKey);
    assert.ok(await read(peer));
    if (scenario === 'wrong owner') {
      db.exec("UPDATE zotseek.metadata SET value='other' WHERE key='schema_owner'");
    }
    db.exec('DETACH DATABASE zotseek');
    const before = readFileSync(path);
    const probe = barrier();
    let probes = 0, attempts = 0;
    hooks.beforeQuery = async sql => {
      if (sql === 'PRAGMA database_list' && ++probes === 1) await probe.wait();
      if (sql.startsWith('ATTACH')) attempts++;
    };

    const first = read(store);
    await probe.entered;
    const index = indexGeneration();
    const pending = index.checking;
    const reads = Promise.allSettled([first, read(peer)]);
    // Let B enter the barrier and prove both stores hold the same check.
    await setImmediate();
    assert.ok(pending);
    assert.equal(index.checking, pending);
    assert.equal(index.accessing?.count, 2);
    assert.equal(probes, 1);
    const stopping = [store.shutdown()];
    if (scenario === 'both closed') stopping.push(peer.shutdown());
    probe.release();
    const [a, b] = await reads;
    await Promise.all(stopping);
    assert.ok(a.status === 'rejected');
    assert.match(a.reason.message, /shut down/);
    if (b.status === 'rejected') {
      // The surviving reader can inherit A's shutdown error in v33.
      assert.match(b.reason.message, scenario === 'wrong owner' ? /shut down|Incompatible/ : /shut down/);
    } else {
      assert.equal(scenario, 'survivor');
      assert.equal(b.value, true);
    }
    const outcome = b.status === 'rejected' ? b.reason.message : b.value;
    const initialProbes = probes;
    const initialAttempts = attempts;
    assert.ok(initialAttempts <= 1);
    if (scenario === 'both closed') {
      await assert.rejects(read(peer), /shut down/);
      assert.equal(attempts, 0);
    } else if (scenario === 'wrong owner') {
      await assert.rejects(read(peer), /Incompatible/);
      await assert.rejects(peer.putBatch([row]), /Incompatible/);
      assert.equal(attempts - initialAttempts, 2);
    } else {
      const needsAttach = !attached();
      assert.deepEqual(await Promise.all([read(peer), read(peer)]), [true, true]);
      assert.equal(attempts - initialAttempts, needsAttach ? 1 : 0);
      await peer.putBatch([{ ...row, itemKey: 'NEXT0002' }]);
      assert.ok(await peer.isIndexedByIdentity('user', 'NEXT0002'));
      const disk = new sqlite.DatabaseSync(path);
      try {
        assert.equal(disk.prepare('SELECT COUNT(*) AS n FROM items').all()[0].n, 2);
        assert.equal(disk.prepare('PRAGMA quick_check').all()[0].quick_check, 'ok');
      } finally { disk.close(); }
    }
    await peer.shutdown();
    assert.equal(attached(), false);
    if (scenario !== 'survivor') assert.deepEqual(readFileSync(path), before);
    t.diagnostic(`B returned ${outcome}. Probes and ATTACH attempts after shutdown of A ` +
      `(${initialProbes}, ${initialAttempts}), final totals (${probes}, ${attempts}).`);
  });
}

test('#217 a host transaction must release a queued write before awaiting a read', { timeout: 3000 }, async t => {
  const { store, z, hooks, attached } = fixture(t);
  const peer = new VectorStoreSQLite();
  await store.init();
  await peer.init();
  const queued = barrier();
  let write!: Promise<void>, stopping!: Promise<void>, read!: Promise<unknown>;
  await z.DB.executeTransaction(async () => {
    // Model a host that admits the write only after its transaction ends.
    hooks.queued = queued.wait;
    write = store.clear();
    await queued.entered;
    stopping = peer.shutdown();
    await setImmediate();
    const index = indexGeneration();
    assert.ok(index.changing);
    let finished = false;
    read = store.getMetadata('schema_owner').finally(() => { finished = true; });
    await setImmediate();
    assert.equal(finished, false);
    assert.equal(index.accessing?.count, 1, 'only the writer has been admitted');
    assert.ok(attached());
    // Awaiting the read here would prevent the transaction from releasing the writer.
  });
  queued.release();
  await Promise.all([write, stopping]);
  assert.equal(await read, 'zotseek-core');
  await store.shutdown();
  assert.equal(attached(), false);
});
