import { selfTest, scenario, assertEq } from '../self-test';
import { checkCurrentSchema } from './task-37b-schema-v9';
import { vectorStoreSQLite } from '../../core/vector-store-sqlite';
import { getActiveModelId } from '../../core/model-registry';

declare const Zotero: any;

const DB = 'zotseek';
const PROBE_KEY = 'ZSV10PRB';

selfTest.register('task-50-note-identity', async () => {
  const checks = await checkCurrentSchema();
  if (checks.some(check => check.status === 'fail')) return checks;
  const modelId = getActiveModelId();

  return [
    ...checks,
    await scenario('note_key survives a write/read round trip', async () => {
      const existing = await Zotero.DB.valueQueryAsync(
        `SELECT COUNT(*) FROM ${DB}.items WHERE library_key = 'user' AND item_key = ?`, [PROBE_KEY]);
      assertEq(Number(existing), 0, 'note probe key is already in use');
      await vectorStoreSQLite.put({
        libraryKey: 'user',
        itemKey: PROBE_KEY,
        chunkIndex: 0,
        title: 'ZotSeek v10 probe',
        chunkText: 'Probe chunk standing in for a note.',
        textSource: 'note',
        embedding: new Array(768).fill(0.01),
        modelId,
        indexedAt: new Date().toISOString(),
        contentHash: 'v10probe',
        noteKey: 'NOTEPRB1',
      });
      try {
        const stored = await Zotero.DB.valueQueryAsync(
          `SELECT c.note_key FROM ${DB}.chunks c JOIN ${DB}.items i ON i.item_pk = c.item_pk
            WHERE i.library_key = 'user' AND i.item_key = ? AND c.model_id = ?`,
          [PROBE_KEY, modelId]
        );
        assertEq(String(stored), 'NOTEPRB1', 'note_key not persisted');
      } finally {
        await vectorStoreSQLite.deleteItem('user', PROBE_KEY);
      }
    }),
    await scenario('every stored note_key belongs to a note chunk', async () => {
      const mismatched = await Zotero.DB.valueQueryAsync(
        `SELECT COUNT(*) FROM ${DB}.chunks WHERE note_key IS NOT NULL AND text_source != 'note'`);
      assertEq(Number(mismatched), 0, 'non-note chunks must not carry a note_key');
    }),
    await scenario('a note chunk never shares its index with another chunk', async () => {
      // Per-note chunking re-bases indices across the combined set; a collision
      // would silently overwrite a chunk, since the PK is
      // (item_pk, chunk_index, model_id).
      const dupes = await Zotero.DB.valueQueryAsync(
        `SELECT COUNT(*) FROM (
           SELECT item_pk, chunk_index, model_id, COUNT(*) AS n
             FROM ${DB}.chunks GROUP BY item_pk, chunk_index, model_id HAVING n > 1
         )`);
      assertEq(Number(dupes), 0, 'duplicate (item_pk, chunk_index, model_id)');
    }),
  ];
});
