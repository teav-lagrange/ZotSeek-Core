import { installZoteroStub } from './helpers/zotero-stub';
import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAndOfferResume, rememberScope, type BulkScope } from '../src/core/indexing-resume';
import { PENDING_INDEX_SCOPE, RESUME_THRESHOLD } from '../src/core/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import type { IVectorStore } from '../src/core/storage-factory';

function fixture(z = installZoteroStub({ 'zotseek.indexNotes': true })) {
  z.Libraries = { userLibraryID: 1, get: () => ({ libraryType: 'user' }) };
  z.Collections = { getAsync: async () => ({ name: 'Selected' }) };
  const indexed = new Set<string>();
  const calls: string[] = [];
  const item = {
    id: 8, key: 'ABCD1234', libraryID: 1, isRegularItem: () => true,
    getDisplayTitle: () => 'Sample', getField: () => '', getNotes: () => [14], getTags: () => [], isAttachment: () => false, isNote: () => false,
  };
  const list = (name: string): any[] => {
    calls.push(name);
    return [item, item, { isRegularItem: () => false }];
  };
  const ctx: Parameters<typeof checkAndOfferResume>[0] = {
    ready: async () => {
      calls.push('ready');
      return {
        getIndexedInputs: async () => new Map([...indexed].map(key => [key, {
          title: 'Sample', abstract: null, summary: ['Sample'], notes: [], wasTruncated: false,
        }])),
        countIndexedItems: async () => 1,
      } as unknown as IVectorStore;
    },
    api: {
      getLibraryItems: async id => list('library' + id),
      getAllLibraryItems: async () => list('all'),
      getCollectionItems: async (id, library) => list(`collection${library}/${id}`),
    },
    backfill: () => ({
      hasExcludeTag: () => false,
      identityOf: () => ({ libraryKey: 'user', itemKey: item.key }),
      isIndexed: async () => true,
      getNote: async () => ({ deleted: false }),
    }),
    confirm() { calls.push('prompt'); return true; },
    repair: async model => { calls.push('repair:' + model); },
    index: async (items, scope) => {
      assert.deepEqual(items, [item]);
      assert.deepEqual(scope, JSON.parse(z.prefs.get(PENDING_INDEX_SCOPE) as string));
      calls.push('index');
    },
    logger: { info() {}, debug() {} },
  };
  const resume = async (value: string | BulkScope) => {
    z.prefs.set(PENDING_INDEX_SCOPE, typeof value === 'string' ? value : JSON.stringify(value));
    await checkAndOfferResume(ctx);
  };
  return { ctx, calls, indexed, resume, pending: () => z.prefs.get(PENDING_INDEX_SCOPE) };
}

test('invalid markers and a repair for a different model never open storage or prompt', async () => {
  const f = fixture();
  for (const raw of ['{', 'null', '[]', '{}', '{"type":"other"}', '{"type":"library","libraryId":-1}',
    '{"type":"collection"}', '{"type":"collections","collections":[null]}',
    '{"type":"notes-backfill","libraryIds":["1"]}', '{"type":"repair","modelId":"old"}']) {
    await f.resume(raw);
    assert.equal(f.pending(), undefined);
  }
  assert.deepEqual(f.calls, []);
});

test('each resumed scope retains its original identities and only passes unique pending items', async () => {
  const one = { libraryId: 1, collectionId: 4 };
  const scopes: Array<[BulkScope, string[]]> = [
    [{ type: 'library', libraryId: 1 }, ['library1']],
    [{ type: 'all-libraries' }, ['all']],
    [{ type: 'collection', ...one }, ['collection1/4']],
    [{ type: 'collections', collections: [one, { libraryId: 9, collectionId: 5 }] },
      ['collection1/4', 'collection9/5']],
    [{ type: 'notes-backfill', libraryIds: [1, 9] }, ['library1', 'library9']],
  ];
  for (const [scope, reads] of scopes) {
    const f = fixture();
    if (scope.type === 'notes-backfill') f.indexed.add('user|ABCD1234');
    await f.resume(scope);
    assert.deepEqual(f.calls, ['ready', ...reads, 'prompt', 'index']);
  }
});

test('resume asks before rechecking the full fingerprint, even for an indexed parent', async () => {
  const f = fixture();
  f.indexed.add('user|ABCD1234');
  f.ctx.confirm = () => { f.calls.push('prompt'); return false; };
  await f.resume({ type: 'all-libraries' });
  assert.equal(f.pending(), undefined);
  assert.deepEqual(f.calls, ['ready', 'all', 'prompt']);
});

test('repair resumes only for its active model', async () => {
  const f = fixture();
  const modelId = getActiveModelId();
  await f.resume({ type: 'repair', modelId });
  assert.deepEqual(f.calls, ['ready', 'prompt', 'repair:' + modelId]);
});

test('repair can resume when every indexed item has only partial passages', async t => {
  const { db, store, zotero } = await openTestStore();
  t.after(() => db.close());
  const f = fixture(zotero);
  f.ctx.ready = async () => store;
  const modelId = getActiveModelId();
  const summaries = Array.from({ length: RESUME_THRESHOLD }, (_, n) => ({
    libraryKey: 'user', itemKey: 'P' + String(n).padStart(7, '0'), modelId,
    title: 'Paper ' + n, textSource: 'summary' as const, chunkIndex: 0,
    chunkText: 'Summary ' + n, embedding: [1, 0], indexedAt: '2026-01-01', contentHash: 'pending',
  }));
  await store.putBatch(summaries, { skipItemModelsFor: new Set(summaries.map(row => 'user|' + row.itemKey)) });
  assert.equal(await store.countIndexedItems(modelId), 0);
  const scope: BulkScope = { type: 'repair', modelId };
  rememberScope(scope, summaries.length, f.ctx.logger);
  // An unresolved library must not consume the marker as an empty repair.
  await checkAndOfferResume(f.ctx);
  assert.deepEqual(f.calls, []);
  assert.equal(f.pending(), JSON.stringify(scope));
  summaries.forEach((row, i) => zotero.itemIds.set('1/' + row.itemKey, i + 1));
  await checkAndOfferResume(f.ctx);
  assert.deepEqual(f.calls, ['prompt', 'repair:' + modelId]);
});

test('an unavailable store preserves the scope for a later startup', async () => {
  const f = fixture();
  f.ctx.ready = async () => { throw new Error('unavailable'); };
  await assert.rejects(() => f.resume({ type: 'all-libraries' }), /unavailable/);
  assert.ok(f.pending());
  assert.deepEqual(f.calls, []);
});

test('only large scoped runs persist a marker', () => {
  const f = fixture();
  const scope: BulkScope = { type: 'all-libraries' };
  rememberScope(undefined, RESUME_THRESHOLD, f.ctx.logger);
  rememberScope(scope, RESUME_THRESHOLD - 1, f.ctx.logger);
  assert.equal(f.pending(), undefined);
  rememberScope(scope, RESUME_THRESHOLD, f.ctx.logger);
  assert.equal(f.pending(), JSON.stringify(scope));
});

test('small and large jobs cannot replace or clear an unrelated repair', () => {
  const f = fixture();
  const repair: BulkScope = {type:'repair', modelId:'previous'};
  const complete = rememberScope(repair, 25, f.ctx.logger);
  for (const n of [1,24,25,100]) {
    rememberScope(undefined, n, f.ctx.logger)();
    rememberScope({type:'library',libraryId:1}, n, f.ctx.logger)();
    assert.equal(f.pending(), JSON.stringify(repair));
  }
  complete();
  assert.equal(f.pending(), undefined);
});

test('a short resumed run clears its own marker and leaves any replacement untouched', async () => {
  const f = fixture();
  const scope: BulkScope = {type:'library', libraryId:1};
  const first = rememberScope(scope, 25, f.ctx.logger);
  assert.equal(f.pending(), JSON.stringify(scope));
  rememberScope(scope, 1, f.ctx.logger)();
  assert.equal(f.pending(), undefined);
  const other: BulkScope = {type:'all-libraries'};
  rememberScope(other, 25, f.ctx.logger);
  first();
  assert.equal(f.pending(), JSON.stringify(other));
});

test('a transient library failure preserves the marker for another startup', async () => {
  const f = fixture();
  f.ctx.api.getAllLibraryItems = async () => { throw Error('library not loaded'); };
  await f.resume({type:'all-libraries'});
  assert.ok(f.pending());
  assert.deepEqual(f.calls, ['ready']);
});

test('v33 markers cannot resume a run or trigger a repair', async () => {
  const z = installZoteroStub({ 'zotseek.bulkIndex.pendingScope': '{"type":"all-libraries"}',
    'zotseek.repair.done': '{}', 'zotseek.repair.offered': '{}' });
  const f = fixture(z);
  await checkAndOfferResume(f.ctx);
  assert.deepEqual(f.calls, []);
  assert.equal(z.prefs.get('zotseek.bulkIndex.pendingScope'), '{"type":"all-libraries"}');
});

test('resuming a note backfill with notes disabled neither reads nor removes them', async () => {
  const f = fixture(installZoteroStub({ 'zotseek.indexNotes': false }));
  const marker = { type: 'notes-backfill' as const, libraryIds: [1] };
  await f.resume(marker);
  assert.deepEqual(f.calls, []);
  assert.equal(f.pending(), JSON.stringify(marker));
});
