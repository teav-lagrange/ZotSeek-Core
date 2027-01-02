/** Read the real repair scope without corrupting live passages to stage a repair. */
import { selfTest, scenario, assertEq, assertTrue } from '../self-test';
import { getScopeV34, getVectorStore } from '../../core/storage-factory';
import { identity } from '../../core/index-rows-v34';

selfTest.register('task-53-repair', async () => {
  const store = getVectorStore();
  const { modelId } = getScopeV34();
  return [
    await scenario('repair includes all previously covered and incomplete parents exactly once', async () => {
      const repair = await store.listIndexedIdentities(modelId, true);
      const keys = new Set(repair.map(identity));
      assertEq(keys.size, repair.length, 'duplicate repair targets');
      assertEq(await store.countIndexedItems(modelId, true), keys.size, 'repair estimate');
      assertTrue(await store.countIndexedItemsWithDocumentText(modelId) <= keys.size);
      const covered = await store.listIndexedIdentities(modelId);
      assertTrue(covered.every(id => keys.has(identity(id))), 'a covered parent is outside repair scope');
    }),
    await scenario('the complement command targets exactly the uncovered identities', async () => {
      const coverage = await store.getCoverage(modelId);
      const missing = await store.getItemsMissingModel(modelId);
      assertEq(coverage.total - coverage.covered, missing.length);
      const covered = new Set((await store.listIndexedIdentities(modelId)).map(identity));
      assertTrue(missing.every(id => !covered.has(identity(id))));
    }),
  ];
});
