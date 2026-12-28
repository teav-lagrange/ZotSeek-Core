import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMA_VERSION } from '../src/core/vector-store-sqlite';
import { selfTest } from '../src/dev/self-test';
import '../src/dev/suites/task-37b-schema-v9';
import '../src/dev/suites/task-50-note-identity';

const schemaSuite = 'task-37b-schema-v9';
const noteSuite = 'task-50-note-identity';

test('the schema diagnostic reads an empty or populated index without writing to it', async t => {
  const { db, store } = await openTestStore();
  t.after(() => db.close());
  for (const populated of [false, true]) {
    if (populated) {
      await store.put({
        libraryKey: 'user', itemKey: 'AAAA1111', chunkIndex: 0, title: 'Paper',
        chunkText: 'Text', textSource: 'content', embedding: [1, 0],
        modelId: 'm', indexedAt: '2026-01-01', contentHash: 'hash',
      });
    }
    db.exec('PRAGMA query_only=ON');
    const result = await selfTest.runSelfTest(schemaSuite);
    assert.deepEqual(result.newErrorsInLog, []);
    assert.equal(result.failed + result.skipped, 0, JSON.stringify(result.scenarios));
    assert.ok(result.passed > 0);
    db.exec('PRAGMA query_only=OFF');
  }
});

for (const [defect, sql, expected] of [
  ['foreign owner', "UPDATE zotseek.metadata SET value='other' WHERE key='schema_owner'", /schema_owner/],
  ['intermediate version', "UPDATE zotseek.metadata SET value='9' WHERE key='schema_version'",
    new RegExp(`schema_version.*expected "${SCHEMA_VERSION}", got "9"`)],
  ['future version', `UPDATE zotseek.metadata SET value='${SCHEMA_VERSION + 1}' WHERE key='schema_version'`,
    /schema_version/],
  ['absent version', "DELETE FROM zotseek.metadata WHERE key='schema_version'", /schema_version/],
  ['missing model column', 'ALTER TABLE zotseek.chunks RENAME COLUMN model_id TO other_id', /chunks\.model_id/],
  ['missing model coverage', 'DROP TABLE zotseek.item_models', /item_models/],
  ['missing note key', 'ALTER TABLE zotseek.chunks DROP COLUMN note_key', /note_key/],
  ['missing PDF key', 'ALTER TABLE zotseek.chunks DROP COLUMN attachment_key', /attachment_key/],
] as const) {
  test(`schema and note diagnostics identify ${defect} before any writes`, async t => {
    const { db } = await openTestStore();
    t.after(() => db.close());
    db.exec(sql);
    db.exec('PRAGMA query_only=ON');
    for (const suite of [schemaSuite, noteSuite]) {
      const result = await selfTest.runSelfTest(suite);
      assert.deepEqual(result.newErrorsInLog, []);
      assert.equal(result.failed, 1, JSON.stringify(result.scenarios));
      const failure = result.scenarios.find(s => s.status === 'fail')!;
      assert.notEqual(failure.name, '__suite_threw__', failure.details);
      assert.match(failure.details ?? '', expected);
    }
  });
}

test('the note round trip never replaces an existing item with the probe key', async t => {
  const { db, store } = await openTestStore();
  t.after(() => db.close());
  await store.put({
    libraryKey: 'user', itemKey: 'ZSV10PRB', chunkIndex: 0, title: 'Original',
    chunkText: 'Keep me', textSource: 'content', embedding: [1, 0],
    modelId: 'm', indexedAt: '2026-01-01', contentHash: 'hash',
  });
  db.exec('PRAGMA query_only=ON');
  const result = await selfTest.runSelfTest(noteSuite);
  const errors = result.scenarios.filter(s => s.status === 'fail');
  assert.equal(errors.length, 1, JSON.stringify(result.scenarios));
  assert.match(errors[0].details ?? '', /probe key is already in use/);
  assert.equal((await store.getAll())[0].chunkText, 'Keep me');
});
