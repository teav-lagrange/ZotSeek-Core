import { barrier, fixture } from './helpers/store-shutdown';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanupObserver } from '../src/core/index-cleanup-observer';
import { IndexingEngine } from '../src/core/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import { SearchEngine } from '../src/core/search-engine';

for (const writer of ['manual', 'silent']) {
  for (const outcome of ['commit', 'rollback', 'still trashed']) {
    test('#197 ' + writer + ' cleanup queued behind a restore: ' + outcome, async t => {
      const { store, z, db, hooks } = fixture(t);
      const engine = new IndexingEngine();
      const modelId = getActiveModelId();
      const items = ['RETURN01', 'STAY0002'].map((key, i) => ({
        id: i + 1, libraryID: 1, key, deleted: false, getField: () => key,
      }));
      z.Libraries.userLibraryID = 1;
      z.Libraries.get = () => ({ libraryType: 'user' });
      z.Items.get = (id: number) => items[id - 1];
      z.Items.getIDFromLibraryAndKey = (_: number, key: string) => items.find(i => i.key === key)?.id;
      z.prefs.set('zotseek.excludeBooks', false);
      db.exec(`CREATE TABLE items(itemID INTEGER PRIMARY KEY, libraryID, key);
        INSERT INTO items VALUES (1,1,'RETURN01'), (2,1,'STAY0002'), (3,2,'RETURN01');
        CREATE TABLE deletedItems(itemID INTEGER PRIMARY KEY);
        INSERT INTO deletedItems VALUES (3);`);
      const invalidated: number[] = [];
      const errors: string[] = [];
      const observer = cleanupObserver({
        engine, ready: async () => store, invalidateCache() {},
        invalidateItems: ids => invalidated.push(...ids),
        logger: { info() {}, error: e => errors.push(e) },
      });
      const search = new SearchEngine({
        isReady: () => true, async init() {},
        embedQuery: async () => ({ embedding: [1, 0], modelId, processingTimeMs: 1 }),
      }, store);
      const matches = async () => (await search.search('survey')).map(r => r.itemKey).sort();
      const gate = barrier();
      const batch = async () => {
        await store.putBatch(items.map(item => ({
          libraryKey: 'user', itemKey: item.key, chunkIndex: 0, title: item.key, chunkText: 'survey',
          textSource: 'summary' as const, embedding: [1, 0], modelId, indexedAt: '2026-01-01', contentHash: 'first',
        })));
        assert.deepEqual(await matches(), ['RETURN01', 'STAY0002']);
        db.exec('INSERT INTO deletedItems VALUES (1)');
        items[0].deleted = true;
        await observer.notify('trash', 'item', [1], {});
        hooks.queued = gate.wait;
      };
      const job = writer === 'manual' ? engine.run(batch) : engine.auto(items, batch);
      // The writer drained the notifier. Its delete is queued, but has no transaction yet.
      await Promise.race([gate.entered, job.then(() => assert.fail('cleanup did not queue'))]);
      if (outcome !== 'still trashed') {
        db.exec('BEGIN; DELETE FROM deletedItems WHERE itemID = 1');
        db.exec(outcome === 'commit' ? 'COMMIT' : 'ROLLBACK');
        // Leave the in-memory flag stale in both directions.
        items[0].deleted = outcome === 'commit';
      }
      gate.release();
      await job;
      assert.deepEqual(errors, []);
      const restored = outcome === 'commit';
      const expected = restored ? ['RETURN01', 'STAY0002'] : ['STAY0002'];
      assert.deepEqual(invalidated, restored ? [] : [1]);
      assert.deepEqual(await matches(), expected);
      for (const table of ['chunks', 'item_models']) {
        assert.deepEqual(db.prepare(`SELECT item_key FROM zotseek.items
          JOIN zotseek.${table} USING (item_pk) ORDER BY item_key`).all().map(row => row.item_key), expected);
      }
    });
  }
}
