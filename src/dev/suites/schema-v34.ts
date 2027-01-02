/** Read-only smoke test of the store used by this build, including an empty index. */
import { getVectorStore } from '../../core/storage-factory';
import { selfTest, scenario, assertEq, assertTrue } from '../self-test';

selfTest.register('schema-v34', async () => {
  const store = getVectorStore();
  return [
    await scenario('the active store owns a separate v34 database', async () => {
      assertTrue(store.v34, 'expected a v34 writer');
      assertTrue(store.getDatabasePath().endsWith('zotseek-core-v34.sqlite'));
      assertEq(await store.getMetadata('schema_owner'), 'zotseek-core');
      assertEq(await store.getMetadata('schema_version'), '34');
      assertEq(await store.getMetadata('indexingMode'), null, 'the request is not global metadata');
    }),
    await scenario('configuration rows never multiply shared passages', async () => {
      const stats = await store.getStats();
      const models = await store.getPerModelStats();
      assertEq(stats.totalChunks, models.reduce((n, m) => n + m.chunks, 0));
      assertTrue(stats.indexedPapers <= stats.totalPapers);
      assertTrue(stats.chunksWithLocation <= stats.totalChunks);
    }),
  ];
});
