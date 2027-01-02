import { database } from './helpers/index-v34';
import { installZoteroStub } from './helpers/zotero-stub';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { counts, IndexStoreV34 } from '../src/core/index-store-v34';
import type { Attempt, Passage, Scope } from '../src/core/index-rows-v34';

const full: Scope = { modelId: 'A', dimensions: 2, mode: 'full', includeChildNotes: true };
const summary: Scope = { ...full, mode: 'abstract', includeChildNotes: false };
const id = { libraryKey: 'user', itemKey: 'ITEM0001' };
const stamp = '2027-01-02T10:00:00Z';
const card: Passage = { sourceType: 'summary', textSource: 'summary', embedding: [1, 0], chunkText: 'original' };
const pdf: Passage = {
  sourceType: 'pdf', textSource: 'content', embedding: [0, 1], chunkText: 'PDF passage',
  pageNumber: 2, attachmentKey: 'PDF00001', paragraphIndex: 0, startChar: 12, endChar: 23, bbox: '[1,2,3,4]',
};
const html: Passage = { ...card, sourceType: 'html', textSource: 'content', chunkText: 'snapshot', attachmentKey: 'HTML0001' };
const note: Passage = { ...card, sourceType: 'note', textSource: 'note', chunkText: 'note', noteKey: 'NOTE0001' };
function attempt(overrides: Partial<Attempt> = {}): Attempt {
  return { ...id, title: 'Title', abstract: null, success: true, chunks: [card, html, pdf, note],
    indexedAt: stamp, contentHash: 'first', ...overrides };
}
function failure(chunks: Passage[] = [], changes: Partial<Attempt> = {}) {
  return attempt({ success: false, indexedAt: undefined, contentHash: undefined, chunks, ...changes });
}
function fixture(t: TestContext) {
  const file = database(t);
  const hidden = new Set<string>();
  const store = new IndexStoreV34(file.open, parent => !hidden.has(parent.libraryKey));
  t.after(() => store.close());
  const one = async (scope = full) => (await store.read(scope, [id]))[0];
  const write = (a: Attempt, scope = full) => store.write(store.begin(scope), [a]);
  const dump = () => ['items', 'models', 'item_models', 'chunks'].map(table =>
    file.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
  return { ...file, store, one, write, hidden, dump };
}

test('T101 keeps the complete last success on refresh failure and rejects the T102 split write', async t => {
  const { write, one, store, sql } = fixture(t);
  await write(attempt({ wasTruncated: true }));
  const before = await one();
  assert.equal(before.chunks[2].pageNumber, 2);
  assert.equal(before.chunks[2].attachmentKey, pdf.attachmentKey);
  const changed = { ...card, chunkText: 'replacement', embedding: [0.5, 0.5] };
  await store.notify(id, 'note');
  sql.length = 0;
  assert.deepEqual(await write(failure([changed], { title: 'New title', abstract: 'New abstract' })), ['retry']);
  assert.ok(!sql.some(q => q.includes('chunk_text')), 'a status-only failure leaves the vector payload alone');
  const actual = await one();
  assert.deepEqual(actual, { ...before, covered: false, needsUpdate: true, needsRetry: true });
  assert.notDeepEqual(actual.chunks[0].embedding, changed.embedding);
  await store.reconnect();
  assert.deepEqual(await one(), actual);
  const fixed = attempt({ title: 'New title', chunks: [changed, html, pdf, note], contentHash: 'fixed' });
  await write(fixed);
  const after = await one();
  assert.equal(after.covered, true);
  assert.equal(after.title, 'New title');
  assert.equal(after.contentHash, 'fixed');
  assert.deepEqual(after.chunks[0].embedding, changed.embedding);
  assert.equal(after.wasTruncated, false);
});

test('T35–T36, T04, T05, T30 keep shared passages and distinguish first progress from a failed refresh', async t => {
  const { one, write, store } = fixture(t);
  await write(attempt({ chunks: [card] }), summary);
  const initial = await one(summary);
  assert.equal(initial.covered, true);
  const expanded = await one();
  assert.equal(expanded.indexedAt, null);
  assert.equal(expanded.covered, false);
  assert.equal(expanded.chunks.length, 1);
  const partial = failure([card, pdf, pdf]);
  await write(partial);
  await write(partial);
  const retry = await one();
  assert.equal(retry.needsRetry, true);
  assert.equal(retry.indexedAt, null);
  assert.equal(retry.contentHash, null);
  assert.equal(retry.chunks.length, 3, 'two identical verified passages, no multiplication');
  assert.deepEqual(await one(summary), initial);
  await write(failure([html]));
  assert.equal((await one()).chunks.length, 4);
  await write(attempt());
  assert.equal((await one()).covered, true);
  await write(failure([]));
  const refresh = await one();
  assert.equal(refresh.indexedAt, stamp);
  assert.equal(refresh.needsRetry, true);
  assert.equal(refresh.chunks.length, 4);
  assert.deepEqual(counts(await store.read(full, [id, id])), { total: 1, searchable: 1, covered: 0, pending: 1, ready: true });
});

test('N1 and N5 need no vector. Loss of empty-read evidence on restart leaves coverage unknown', async t => {
  const { store, db } = fixture(t);
  const empty = { ...id, itemKey: 'EMPTY001' };
  const failed = { ...id, itemKey: 'FAILED01' };
  const all = [failed, empty, id, empty];
  await store.write(store.begin(summary), [failure([], failed), attempt({ ...empty, chunks: [] })]);
  const rows = await store.read(summary, all);
  assert.equal(rows[0].needsRetry, true);
  assert.equal(rows[0].indexedAt, null);
  assert.equal(rows[1].indexedAt, stamp);
  assert.equal(rows[1].contentHash, 'first');
  assert.equal(rows[2].title, null);
  assert.deepEqual(counts(rows), { total: 3, searchable: 0, covered: 1, pending: 1, ready: false });
  assert.equal(db.prepare('SELECT * FROM chunks').all().length, 0);
  await store.reconnect();
  assert.deepEqual(counts(await store.read(summary, all)), { total: 3, searchable: 0, covered: 0, pending: 1, ready: false });
});

test('T77 and T104 remove only confirmed keys and keep the surviving note and PDF links intact', async t => {
  const { write, one } = fixture(t);
  const supplement = { ...pdf, attachmentKey: 'PDF00002' };
  const second = { ...note, noteKey: 'NOTE0002' };
  await write(attempt({ chunks: [card, pdf, supplement, note, second] }));
  await write(failure([card], { removedSources: [{ sourceType: 'pdf', key: pdf.attachmentKey! }] }));
  const partial = await one();
  assert.deepEqual(partial.chunks.map(p => p.attachmentKey ?? p.noteKey), [undefined, 'PDF00002', 'NOTE0001', 'NOTE0002']);
  assert.equal(partial.needsRetry, true);
  assert.equal(partial.contentHash, 'first');
  await write(attempt({ chunks: [card, supplement, second], contentHash: 'surviving' }));
  assert.deepEqual((await one()).chunks.map(p => p.attachmentKey ?? p.noteKey), [undefined, 'PDF00002', 'NOTE0002']);
});

const scopes: Scope[] = (['abstract', 'intermediate', 'full'] as const).flatMap(mode =>
  [false, true].map(includeChildNotes => ({ ...full, mode, includeChildNotes })));

test('T103 and T127 reduce only the confirmed request. Keep twelve histories and a pending incident', async t => {
  const { db, store, one, write, dump } = fixture(t);
  // First establish all six configurations per model on a summary-only parent.
  for (const modelId of ['A', 'B']) {
    for (const scope of scopes) await write(attempt({ chunks: [card] }), { ...scope, modelId });
    await write(attempt({ contentHash: 'expanded' }), { ...full, modelId });
  }
  await write(failure([]));
  const rows = () => db.prepare(`SELECT model_id,indexing_mode,include_child_notes,indexed_at,content_hash,needs_retry
    FROM item_models JOIN models USING(model_pk) ORDER BY 1,2,3`).all();
  // Simulate fresh previous verifications of the subsets before the reduction.
  db.exec('UPDATE item_models SET needs_update=0');
  const history = rows();
  assert.equal(history.length, 12);
  const before = dump();
  const noNotes = { ...full, includeChildNotes: false };
  assert.equal((await one(noNotes)).chunks.length, 3);
  assert.equal(await store.reduce(store.begin({ ...noNotes, kind: 'automatic', confirmReduction: true }), id), 'deferred');
  assert.deepEqual(await store.write(store.begin(noNotes), [attempt({ chunks: [card] })]), ['deferred']);
  assert.deepEqual(dump(), before);
  assert.equal(await store.reduce(store.begin({ ...noNotes, confirmReduction: true }), id), 'reduced');
  assert.deepEqual(rows(), history);
  for (const scope of scopes) {
    const row = await one(scope);
    assert.equal(row.needsUpdate, scope.includeChildNotes);
    assert.equal(row.needsRetry, scope.mode === 'full' && scope.includeChildNotes);
    const peer = await one({ ...scope, modelId: 'B' });
    assert.equal(peer.needsUpdate, false);
    assert.equal(peer.chunks.length, 1 + Number(scope.includeChildNotes) + (scope.mode === 'full' ? 2 : Number(scope.mode === 'intermediate')));
  }
  assert.equal(await store.reduce(store.begin({ ...summary, confirmReduction: true }), id), 'reduced');
  assert.equal((await one(summary)).needsUpdate, false);
  assert.equal((await one()).chunks.length, 1);
  assert.equal((await one(noNotes)).needsUpdate, true);
  assert.deepEqual(rows(), history);
  assert.equal(db.prepare('SELECT * FROM chunks').all().length, 5);
});

test('T88 freezes the request and preserves notifications during a pass across model scopes', async t => {
  const { store, write, one } = fixture(t);
  for (const scope of scopes) await write(attempt({ chunks: [card] }), scope);
  const input = { ...full };
  const stale = store.begin(input);
  input.mode = 'abstract';
  input.includeChildNotes = false;
  await store.notify(id, 'pdf');
  await store.write(stale, [attempt({ chunks: [card], contentHash: 'observed' })]);
  assert.equal((await one()).contentHash, 'observed');
  for (const scope of scopes) assert.equal((await one(scope)).needsUpdate, scope.mode === 'full');
  await store.notify(id, 'note');
  await store.notify(id, 'html');
  for (const scope of scopes) assert.equal((await one(scope)).needsUpdate, scope.mode !== 'abstract' || scope.includeChildNotes);
  await store.notify(id, 'summary');
  for (const scope of scopes) assert.equal((await one(scope)).needsUpdate, true);
  await write(attempt({ chunks: [card] }));
  assert.equal((await one()).needsUpdate, false);
  assert.equal((await one(summary)).needsUpdate, true);
});

test('T92, T128 and T96 separate ordinary unchanged inputs from a full repair', async t => {
  const { store, write, one, db } = fixture(t);
  await write(attempt());
  db.exec('DELETE FROM chunks WHERE chunk_index=1');
  const repair = attempt({ indexedAt: '2027-01-02T12:00:00Z' });
  assert.deepEqual(await write(repair), ['unchanged']);
  assert.equal((await one()).chunks.length, 3);
  assert.equal((await one()).indexedAt, stamp);
  await store.write(store.begin({ ...full, kind: 'repair' }), [repair]);
  assert.equal((await one()).chunks.length, 4);
  assert.equal((await one()).indexedAt, repair.indexedAt);
  db.exec('DELETE FROM chunks');
  assert.deepEqual(await write(attempt()), ['success']);
  assert.equal((await one()).chunks.length, 4);
});

test('T108 and T115 filter cached selections on access loss, keeping same-title items distinct', async t => {
  const { store, hidden, db } = fixture(t);
  const group = { ...id, libraryKey: 'group:42' };
  await store.write(store.begin(full), [failure([card]), failure([card], group)]);
  const read = () => store.read(full, [id, group, id]);
  const before = await read();
  assert.equal(counts(before).pending, 2);
  assert.equal(await read(), before);
  hidden.add(group.libraryKey);
  assert.deepEqual(counts(await read()), { total: 1, searchable: 1, covered: 0, pending: 1, ready: true });
  assert.equal(db.prepare('SELECT * FROM items').all().length, 2);
  hidden.clear();
  store.invalidateAccess();
  assert.equal(counts(await read()).searchable, 2);
  assert.equal(await store.remove(group, 'confirmed'), true);
  assert.equal(counts(await read()).pending, 1);
  assert.equal(await store.remove(group, 'confirmed'), false);
});

for (const outcome of ['commit', 'rollback']) {
  test('T110–T111 defer cleanup until a Zotero restore ends in ' + outcome, async t => {
    const { store, write, one } = fixture(t);
    await write(attempt());
    const z = installZoteroStub();
    z.Libraries.userLibraryID = 1;
    let probes = 0;
    z.Item = class {
      libraryID = 0;
      key = '';
      id = 0;
      deleted = outcome === 'commit';
      async loadPrimaryData() {
        assert.equal(this.libraryID, 1);
        assert.equal(this.key, id.itemKey);
        probes++;
        this.id = 1;
        this.deleted = outcome === 'rollback';
      }
    };
    let finish!: () => void;
    const restore = new Promise<void>((resolve, reject) => {
      finish = () => outcome === 'commit' ? resolve() : reject(new Error('rollback'));
    });
    const target = { ...id };
    const removal = store.removeAfter(target, restore);
    target.itemKey = 'REUSED01';
    assert.equal((await one()).covered, true);
    assert.equal(probes, 0);
    finish();
    assert.equal(await removal, outcome === 'rollback');
    assert.equal(probes, 1);
    assert.equal((await one()).covered, outcome === 'commit');
  });
}

test('T14, T04 and T77 preserve the correct flags and ignore harmless changes in the inferred vector', async t => {
  const { one, write } = fixture(t);
  await write(failure([], { title: '' }));
  await write(failure([card, pdf]));
  const partial = await one();
  assert.equal(partial.title, 'Title');
  assert.equal(partial.chunks.length, 2);
  assert.equal(partial.indexedAt, null);
  assert.equal(partial.needsRetry, true);
  assert.equal(partial.needsUpdate, false);
  await write(failure([card, { ...pdf, embedding: [0.01, 1] }]));
  assert.deepEqual(await one(), partial);
  await write(attempt());
  await write(failure([], { removedSources: [{ sourceType: 'pdf', key: pdf.attachmentKey! }] }));
  assert.equal((await one()).needsRetry, true);
  assert.equal((await one()).needsUpdate, false);
});

for (const size of [1, 10]) {
  test(`v34 batches ${size} parents and skips redundant passage reads and writes`, async t => {
    const { store, db, sql } = fixture(t);
    const batch = Array.from({ length: size }, (_, i) => attempt({ itemKey: 'PAPER' + i }));
    const first = await store.write(store.begin(full), batch);
    assert.deepEqual(first, batch.map(() => 'success'));
    const read = () => store.read(full, batch);
    sql.length = 0;
    const loaded = await read();
    assert.equal(loaded.length, size);
    assert.equal(loaded.flatMap(r => r.chunks).length, size * 4);
    assert.equal(sql.filter(q => q.includes('FROM items i')).length, 1);
    assert.equal(sql.filter(q => q.includes('chunk_text')).length, 1);
    const version = () => db.prepare('PRAGMA data_version').all()[0].data_version;
    const before = version();
    sql.length = 0;
    const second = await store.write(store.begin(full), batch);
    assert.deepEqual(second, batch.map(() => 'unchanged'));
    assert.equal(version(), before);
    assert.equal(sql.filter(q => q.includes('FROM items i')).length, 1);
    assert.ok(!sql.some(q => /chunk_text|INSERT|DELETE|UPDATE/.test(q)));
    assert.equal(await read(), loaded);
    await assert.rejects(store.write(store.begin(full), [batch[0], batch[0]]), /Duplicate/);
    const modified = [...batch];
    modified[0] = { ...modified[0], title: 'Updated', contentHash: 'next' };
    sql.length = 0;
    assert.deepEqual(await store.write(store.begin(full), modified), ['success', ...second.slice(1)]);
    assert.equal((await read())[0].title, 'Updated');
    assert.ok(!sql.some(q => /DELETE FROM chunks|INSERT INTO chunks/.test(q)), 'metadata-only change');
  });
}

test('v34 rolls back each stage of a mixed write and discards its cache on error', async t => {
  const { store, dump, db, hooks } = fixture(t);
  const items = [attempt(), attempt({ itemKey: 'ITEM0002' })];
  const next = items.map(a => ({ ...a, title: 'After', contentHash: 'after', chunks: [{ ...card, chunkText: 'after' }] }));
  await store.write(store.begin(full), items);
  const before = dump();
  const read = () => store.read(full, items);
  const original = await read();
  for (const stage of ['INSERT INTO items', 'UPDATE item_models', 'DELETE FROM chunks', 'INSERT INTO chunks', 'INSERT INTO item_models']) {
    let second = false;
    hooks.after = async sql => {
      if (sql.startsWith('INSERT INTO items')) second = !second;
      if (!second && sql.startsWith(stage)) throw new Error('forced conflict');
    };
    await assert.rejects(store.write(store.begin(full), next), /forced conflict/, stage);
    assert.deepEqual(dump(), before);
    const readBack = await read();
    assert.notEqual(readBack, original);
    assert.deepEqual(readBack, original);
  }
  hooks.after = async () => {};
  const controller = new AbortController();
  hooks.after = async sql => { if (sql.startsWith('INSERT INTO chunks')) controller.abort(); };
  await assert.rejects(store.write(store.begin({ ...full, signal: controller.signal }), next), /cancelled/);
  assert.deepEqual(dump(), before);
  hooks.after = async () => {};
  await store.write(store.begin(full), next);
  assert.equal((await read())[1].title, 'After');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('v34 rolls back confirmed reductions including flags if cancellation arrives after removal', async t => {
  const { store, write, dump, hooks } = fixture(t);
  await write(attempt());
  await write(failure());
  const before = dump();
  const control = new AbortController();
  hooks.after = async sql => { if (sql.startsWith('UPDATE item_models')) control.abort(); };
  await assert.rejects(store.reduce(store.begin({ ...summary, confirmReduction: true, signal: control.signal }), id), /cancelled/);
  assert.deepEqual(dump(), before);
});

test('v34 rechecks the full stable identity if a queued delete finds its numeric key reused', async t => {
  const { store, write, hooks, db } = fixture(t);
  await write(attempt());
  let replaced = false;
  hooks.after = async sql => {
    if (!replaced && sql.startsWith('SELECT item_pk FROM items')) {
      replaced = true;
      db.exec("UPDATE items SET item_key='NEW00001' WHERE item_key='ITEM0001'");
    }
  };
  assert.equal(await store.remove(id, 'confirmed'), false);
  const [replacement] = await store.read(full, [{ ...id, itemKey: 'NEW00001' }]);
  assert.equal(replacement.covered, true);
  assert.equal(replacement.chunks.length, 4);
});

test('v34 rejects invalid models, passages, scope and empty-success markers without partial writes', async t => {
  const { write, dump } = fixture(t);
  await write(attempt());
  const before = dump();
  await assert.rejects(write(attempt(), { ...full, dimensions: 3 }), /dimensions/);
  for (const bad of [
    attempt({ contentHash: 'changed', chunks: [{ ...pdf, embedding: [0] }] }),
    attempt({ contentHash: 'changed', chunks: [{ ...pdf, embedding: [NaN, 1] }] }),
    attempt({ contentHash: 'changed', chunks: [{ ...pdf, attachmentKey: undefined }] }),
    attempt({ contentHash: '', chunks: [] }),
    attempt({ chunks: [], wasTruncated: true }),
  ]) {
    await assert.rejects(write(bad));
    assert.deepEqual(dump(), before);
  }
  await assert.rejects(write(attempt({ chunks: [pdf] }), { ...summary, modelId: 'other' }), /outside/);
  assert.deepEqual(dump(), before);
});

test('v34 keeps the requested identity, child link and vector while a write is queued', async t => {
  const { write, one } = fixture(t);
  const passage = { ...pdf, embedding: [1, 0] };
  const entry = attempt({ chunks: [passage] });
  const queued = write(entry);
  entry.itemKey = 'CHANGED1';
  passage.attachmentKey = 'MOVED001';
  passage.embedding[0] = 9;
  await queued;
  const [saved] = (await one()).chunks;
  assert.equal(saved.attachmentKey, pdf.attachmentKey);
  assert.deepEqual(saved.embedding, [1, 0]);
});

test('v34 keeps a newer notification arriving while SQLite writes and checks the requested source', async t => {
  const { store, hooks, write, one } = fixture(t);
  const pass = store.begin(summary);
  await store.notify(id, 'pdf');
  await store.write(pass, [attempt({ chunks: [card] })]);
  assert.equal((await one(summary)).needsUpdate, false);
  let notification: Promise<void> | undefined;
  hooks.after = async sql => {
    if (sql.startsWith('INSERT INTO chunks')) notification = store.notify(id, 'note');
  };
  await write(attempt());
  assert.ok(notification);
  await notification;
  assert.equal((await one()).needsUpdate, true);
  assert.equal((await one(summary)).needsUpdate, false);
});

test('Repair compares passage content and navigation even at equal counts and skips identical writes', async t => {
  const { store, write, db, sql, one, dump } = fixture(t);
  await write(attempt());
  const expected = dump();
  const next = attempt({ indexedAt: '2027-01-02T18:00:00Z' });
  const repair = () => store.commit(store.begin({ ...full, kind: 'repair' }), [next]);
  sql.length = 0;
  assert.deepEqual(await repair(), [{ outcome: 'unchanged', inserted: 0 }]);
  assert.ok(!sql.some(q => /^(UPDATE|INSERT|DELETE)/i.test(q.trim())));
  assert.deepEqual(dump(), expected);
  db.exec(`UPDATE chunks SET page_number=NULL, attachment_key='STALEPDF' WHERE source_type='pdf';
    UPDATE chunks SET note_key='OLDNOTE1' WHERE source_type='note';
    UPDATE chunks SET chunk_text=NULL WHERE source_type='html'`);
  assert.deepEqual(await repair(), [{ outcome: 'success', inserted: 4 }]);
  assert.deepEqual(dump()[3], expected[3]);
  assert.equal((await one()).indexedAt, next.indexedAt);
  assert.deepEqual(await repair(), [{ outcome: 'unchanged', inserted: 0 }]);
  await store.notify(id, 'note');
  assert.deepEqual(await repair(), [{ outcome: 'success', inserted: 0 }]);
  assert.ok((await one()).covered);
});

test('Repair keeps verified empty evidence in memory and renews it after restart', async t => {
  const { store, write, one } = fixture(t);
  await write(attempt({ chunks: [] }));
  const next = attempt({ indexedAt: '2027-01-02T18:00:00Z', chunks: [] });
  const repair = () => store.write(store.begin({ ...full, kind: 'repair' }), [next]);
  assert.deepEqual(await repair(), ['unchanged']);
  await store.reconnect();
  assert.equal((await one()).covered, false);
  assert.deepEqual(await repair(), ['success']);
  assert.equal((await one()).indexedAt, next.indexedAt);
  assert.equal((await one()).covered, true);
  assert.deepEqual(await repair(), ['unchanged']);
});

test('T88 flags a relevant notification during the last repair statement before declaring completion', async t => {
  const { store, write, hooks, one } = fixture(t);
  await write(attempt());
  let pending: Promise<void> | undefined;
  hooks.after = async sql => {
    if (sql.startsWith('INSERT INTO item_models')) pending = store.notify(id, 'pdf');
  };
  const pass = store.begin({ ...full, kind: 'repair' });
  const result = await store.commit(pass, [attempt({ contentHash: 'changed' })]);
  assert.deepEqual(result, [{ outcome: 'success', inserted: 0, pending: true }]);
  assert.ok(pending);
  await pending;
  assert.equal((await one()).needsUpdate, true);
  const narrower = store.begin({ ...summary, kind: 'repair', confirmReduction: true });
  const [unaffected] = await store.commit(narrower, [attempt({ chunks: [card] })]);
  assert.equal(unaffected.pending, undefined);
  await pending;
});
