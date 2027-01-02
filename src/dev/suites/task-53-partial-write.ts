/** Inspect partial attempts in a dedicated fixture without modifying its live index. */
import { selfTest, scenario, assertEq, assertTrue, type Scenario } from '../self-test';
import { getScopeV34, getVectorStore } from '../../core/storage-factory';
import { identity } from '../../core/index-rows-v34';

selfTest.register('task-53-partial-write', async () => {
  const store = getVectorStore();
  const scope = getScopeV34();
  const attempts = await store.listIndexedIdentities(scope.modelId, true);
  const missing = new Set((await store.getItemsMissingModel(scope.modelId)).map(identity));
  const pending = attempts.filter(id => missing.has(identity(id))).slice(0, 10);
  const name = 'incomplete attempts retain searchable passages without asserting success';
  if (!pending.length) {
    return [{ name, status: 'skip', durationMs: 0, details: 'No incomplete attempts in this profile.' } as Scenario];
  }
  return [await scenario(name, async () => {
    assertTrue(store.v34);
    const rows = await store.v34.read(scope, pending);
    assertEq(rows.length, pending.length);
    for (const row of rows) {
      assertTrue(!row.covered, 'an incomplete attempt appeared covered');
      assertEq(row.indexedAt === null, row.contentHash === null, 'last success is inconsistent');
      assertEq(await store.isIndexedByIdentity(row.libraryKey, row.itemKey), row.chunks.length > 0);
      for (const chunk of row.chunks) {
        assertEq(chunk.embedding.length, scope.dimensions);
        assertEq(!!chunk.noteKey, chunk.sourceType === 'note');
        assertEq(!!chunk.attachmentKey, chunk.sourceType === 'html' || chunk.sourceType === 'pdf');
      }
    }
  })];
});
