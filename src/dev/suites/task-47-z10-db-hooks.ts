import { selfTest, scenario, assertTrue, assertEq } from '../self-test';
import { collectCollectionItems } from '../../utils/collection-items';
import { searchEngine } from '../../core/search-engine';
import { isSearchInProgress } from '../../core/search-activity';

declare const Zotero: any;

/** Minimal stand-in for a Zotero item as collectCollectionItems sees it. */
function fakeItem(id: number, regular = true): any {
  return { id, isRegularItem: () => regular };
}

/** Stub API returning a canned item list per collection ID. */
function fakeAPI(byCollection: Record<number, any[]>) {
  const calls: Array<{ collectionId: number; libraryId?: number }> = [];
  return {
    calls,
    getCollectionItems: async (collectionId: number, libraryId?: number) => {
      calls.push({ collectionId, libraryId });
      return byCollection[collectionId] ?? [];
    },
  };
}

selfTest.register('task-47-z10-db-hooks', async () => {
  return [
    await scenario('collectCollectionItems de-duplicates across collections', async () => {
      // Item 2 sits in both collections; it should be indexed once.
      const api = fakeAPI({ 10: [fakeItem(1), fakeItem(2)], 20: [fakeItem(2), fakeItem(3)] });
      const items = await collectCollectionItems(api, [
        { libraryId: 1, collectionId: 10 },
        { libraryId: 1, collectionId: 20 },
      ]);
      assertEq(items.length, 3, 'three distinct items');
      assertEq(items.map((i: any) => i.id).join(','), '1,2,3', 'first-seen order preserved');
    }),

    await scenario('collectCollectionItems drops non-regular items', async () => {
      const api = fakeAPI({ 10: [fakeItem(1), fakeItem(2, false), { id: 3 }] });
      const items = await collectCollectionItems(api, [{ libraryId: 1, collectionId: 10 }]);
      assertEq(items.length, 1, 'attachments/notes and shapeless rows are skipped');
      assertEq(items[0].id, 1);
    }),

    await scenario('collectCollectionItems passes the owning library per collection', async () => {
      // Zotero 10 allows selecting collections across libraries at once, so the
      // library ID must travel with each collection rather than being assumed.
      const api = fakeAPI({ 10: [fakeItem(1)], 20: [fakeItem(2)] });
      await collectCollectionItems(api, [
        { libraryId: 1, collectionId: 10 },
        { libraryId: 7, collectionId: 20 },
      ]);
      assertEq(api.calls.length, 2);
      assertEq(api.calls[0].libraryId, 1);
      assertEq(api.calls[1].libraryId, 7, 'group library ID is not overwritten by the user library');
    }),

    await scenario('empty selection resolves to no items without calling the API', async () => {
      const api = fakeAPI({});
      const items = await collectCollectionItems(api, []);
      assertEq(items.length, 0);
      assertEq(api.calls.length, 0);
    }),

    await scenario('a collection that resolves to nothing is tolerated', async () => {
      const api = fakeAPI({ 10: [] });
      const items = await collectCollectionItems(api, [{ libraryId: 1, collectionId: 10 }]);
      assertEq(items.length, 0, 'empty collection contributes nothing rather than throwing');
    }),

    await scenario('Zotero exposes the idle maintenance hook', async () => {
      assertTrue(typeof Zotero.DB.onIdle === 'function', 'Missing DB.onIdle');
    }),

    await scenario('a running search is visible to the idle-compaction guard', async () => {
      // The idle observer needs 300s without user input, so a human searching cannot
      // collide with it, but an agent searching over the MCP/REST server while
      // the user is away can. The guard reads this flag.
      assertTrue(!isSearchInProgress(), 'a stale flag was left set before this scenario');

      const pending = searchEngine.search('trust in automated decisions', { topK: 3 });
      assertTrue(isSearchInProgress(), 'the search did not register as in progress');

      await pending;
      assertTrue(!isSearchInProgress(), 'the flag did not clear when the search finished');
    }),
  ];
});
