import { database } from './helpers/index-v34';
import { installAccessibleItems } from './helpers/accessible-items';
import { installZoteroStub } from './helpers/zotero-stub';
import { barrier } from './helpers/store-shutdown';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IndexStoreV34 } from '../src/core/index-store-v34';

const scope = { modelId: 'a', dimensions: 2, mode: 'full' as const, includeChildNotes: true };
const id = { libraryKey: 'user', itemKey: 'PAPER001' };

installAccessibleItems(installZoteroStub(), new Map([['1/' + id.itemKey, 1]]));

function save(store: IndexStoreV34, title: string, pass = store.begin(scope)) {
  return store.write(pass, [{
    ...id, title, abstract: null, success: true, indexedAt: '2027-01-02T12:00:00Z', contentHash: title,
    chunks: [{ sourceType: 'summary', textSource: 'summary', chunkText: title, embedding: [1, 0] }],
  }]);
}

async function read(store: IndexStoreV34) {
  const [row] = await store.read(scope, [id]);
  return row;
}

// The v34 counterpart of the forced #217 schedule. There is no shared ATTACH.
for (const both of [false, true]) {
  test('v34 closes ' + (both ? 'both stores' : 'only A') + ' during open', { timeout: 3000 }, async t => {
    const { open } = database(t);
    const opening = barrier();
    const calls: string[] = [];
    const a = new IndexStoreV34(async () => { calls.push('A'); await opening.wait(); return open(); });
    const b = new IndexStoreV34(() => { calls.push('B'); return open(); });
    const first = read(a);
    await opening.entered;
    const reads = Promise.allSettled([first, read(b)]);
    const closing = [a.close()];
    if (both) closing.push(b.close());
    opening.release();
    const [left, right] = await reads;
    await Promise.all(closing);
    assert.ok(left.status === 'rejected');
    assert.match(left.reason.message, /clos|shut down/i);
    await assert.rejects(read(a), /clos|shut down/i);
    if (both) {
      assert.ok(right.status === 'rejected');
      assert.match(right.reason.message, /clos|shut down/i);
      assert.deepEqual(calls, ['A']);
    } else {
      assert.ok(right.status === 'fulfilled');
      assert.equal(right.value.title, null);
      await save(b, 'Still writable');
      assert.equal((await read(b)).title, 'Still writable');
      assert.deepEqual(calls, ['A', 'B']);
    }
    await b.close();
  });
}

test('v34 propagates a rejected open only to its caller and permits a later retry', { timeout: 3000 }, async t => {
  const { open } = database(t);
  const rejected = new Error('Incompatible ZotSeek-Core v34 schema');
  let attempts = 0;
  const a = new IndexStoreV34(async () => {
    if (++attempts === 1) throw rejected;
    return open();
  });
  const b = new IndexStoreV34(open);
  await Promise.all([assert.rejects(read(a), e => e === rejected), save(b, 'Committed by B')]);
  assert.equal(attempts, 1);
  assert.equal((await read(a)).title, 'Committed by B');
  assert.equal(attempts, 2);
  await Promise.all([a.close(), b.close()]);
});

test('v34 closing during reconnect rejects the in-flight reopen', { timeout: 3000 }, async t => {
  const { open } = database(t);
  const opening = barrier();
  let attempts = 0;
  const store = new IndexStoreV34(async () => {
    if (++attempts === 2) await opening.wait();
    return open();
  });
  await read(store);
  const reconnect = store.reconnect();
  await opening.entered;
  const closing = store.close();
  opening.release();
  await Promise.all([closing, assert.rejects(reconnect, /clos|shut down/i)]);
  await assert.rejects(read(store), /clos|shut down/i);
  assert.equal(attempts, 2);
});

test('v34 a closed store cannot invalidate a pending pass on another store', async t => {
  const { open } = database(t);
  const a = new IndexStoreV34(open);
  const b = new IndexStoreV34(open);
  await a.close();
  const pass = b.begin(scope);
  await assert.rejects(async () => a.notify(id, 'summary'), /clos|shut down/i);
  await save(b, 'Verified', pass);
  const current = await read(b);
  await b.close();
  assert.equal(current.needsUpdate, false);
  assert.equal(current.covered, true);
});

for (const cause of ['shutdown', 'access loss']) {
  test('v34 ' + cause + ' rolls back an unfinished write before a peer reads', { timeout: 3000 }, async t => {
    const { open, db, hooks } = database(t);
    let allowed = true;
    const writer = new IndexStoreV34(open, () => allowed);
    const reader = new IndexStoreV34(open);
    await save(writer, 'Committed');
    await read(reader);
    const inserted = barrier();
    hooks.after = async query => {
      if (/INSERT INTO chunks/i.test(query)) await inserted.wait();
    };
    const write = save(writer, 'Uncommitted');
    await inserted.entered;
    const pending = read(reader);
    const closing = cause === 'shutdown' ? writer.close() : undefined;
    if (cause === 'access loss') allowed = false;
    inserted.release();
    await assert.rejects(write, cause === 'shutdown' ? /clos|shut down/i : /access lost/i);
    await closing;
    const snapshot = await pending;
    assert.equal(snapshot.title, 'Committed');
    assert.equal(snapshot.contentHash, 'Committed');
    assert.equal(snapshot.chunks[0].chunkText, 'Committed');
    assert.equal(db.prepare('SELECT chunk_text FROM chunks').all()[0].chunk_text, 'Committed');
    await save(reader, 'Recovered');
    await Promise.all([reader.close(), writer.close()]);
  });
}

test('v34 refreshes cached passages and flags after another connection commits', async t => {
  const { open, db, sql } = database(t);
  const a = new IndexStoreV34(open);
  const b = new IndexStoreV34(open);
  await save(b, 'First');
  assert.equal((await read(a)).chunks[0].chunkText, 'First');
  sql.length = 0;
  await read(a);
  assert.ok(!sql.some(query => /FROM chunks/i.test(query)), 'cache hit avoids reading passages');
  await save(b, 'Second');
  const changed = await read(a);
  assert.equal(changed.title, 'Second');
  assert.equal(changed.chunks[0].chunkText, 'Second');
  assert.equal(changed.contentHash, 'Second');
  // Bypass all in-process invalidation. The owner of the cached entry must
  // notice a data_version change even when no stored fingerprint changed.
  db.exec('UPDATE item_models SET needs_update=1');
  sql.length = 0;
  assert.equal((await read(a)).needsUpdate, true);
  assert.ok(sql.some(query => /PRAGMA .*data_version/i.test(query)));
  await Promise.all([a.close(), b.close()]);
});

test('v34 an in-flight read respects revoked access before returning passages', { timeout: 3000 }, async t => {
  const { open, hooks } = database(t);
  let allowed = true;
  const store = new IndexStoreV34(open, () => allowed);
  await save(store, 'Restricted');
  const fetched = barrier();
  hooks.after = async query => {
    if (/chunk_text[\s\S]+FROM chunks/i.test(query)) await fetched.wait();
  };
  const pending = store.read(scope, [id]);
  await fetched.entered;
  allowed = false;
  store.invalidateAccess();
  fetched.release();
  const visible = await pending;
  const second = await store.read(scope, [id]);
  allowed = true;
  assert.equal((await read(store)).title, 'Restricted');
  await store.close();
  assert.deepEqual(visible, []);
  assert.deepEqual(second, []);
});

test('v34 serializes compaction with peer reads and a reconnect', { timeout: 3000 }, async t => {
  const { open, db, hooks, sql } = database(t);
  const a = new IndexStoreV34(open);
  let opens = 0;
  const b = new IndexStoreV34(() => { opens++; return open(); });
  await save(a, 'Before');
  assert.equal((await read(b)).title, 'Before');
  const vacuum = barrier();
  hooks.after = async query => {
    if (/^\s*VACUUM\b/i.test(query)) await vacuum.wait();
  };
  const compaction = a.compact();
  await vacuum.entered;
  const count = sql.length;
  const reconnect = b.reconnect();
  const readers = [read(a), read(b), read(b)];
  await setImmediate();
  assert.equal(sql.length, count, 'no SQL can pass the pending compaction');
  assert.equal(opens, 1);
  vacuum.release();
  await Promise.all([compaction, reconnect]);
  assert.deepEqual((await Promise.all(readers)).map(row => row.title), ['Before', 'Before', 'Before']);
  assert.equal(opens, 2);
  await save(b, 'After');
  assert.equal((await read(a)).title, 'After');
  await Promise.all([a.close(), b.close()]);
  assert.equal(db.prepare('PRAGMA quick_check').all()[0].quick_check, 'ok');
});
