import { selfTest, scenario, assertEq, assertTrue, type Scenario } from '../self-test';
import { SCHEMA_OWNER, SCHEMA_VERSION } from '../../core/index-schema';

declare const Zotero: any;

interface Column {
  name: string;
  type: string;
  notnull: number;
}

/** Inspect the attached index as it stands. Initializing or migrating here could hide a defect. */
export async function checkCurrentSchema(): Promise<Scenario[]> {
  const chunks: Column[] = await Zotero.DB.queryAsync('PRAGMA zotseek.table_info(chunks)');
  const models: Column[] = await Zotero.DB.queryAsync('PRAGMA zotseek.table_info(item_models)');
  const checks = [
    await scenario('chunks table has model_id column', async () => {
      assertTrue(chunks.some(c => c.name === 'model_id'), 'chunks.model_id missing');
    }),
    await scenario('item_models table exists with expected columns', async () => {
      for (const name of ['item_pk', 'model_id', 'pages_indexed']) {
        assertTrue(models.some(c => c.name === name), `item_models.${name} missing`);
      }
    }),
    await scenario('schema_version matches the current store', async () => {
      const version = await Zotero.DB.valueQueryAsync(
        "SELECT value FROM zotseek.metadata WHERE key = 'schema_version'");
      const owner = await Zotero.DB.valueQueryAsync(
        "SELECT value FROM zotseek.metadata WHERE key = 'schema_owner'");
      assertEq(owner, SCHEMA_OWNER, 'metadata.schema_owner');
      assertTrue(version != null && version !== false, 'metadata.schema_version missing');
      assertEq(String(version), String(SCHEMA_VERSION), 'metadata.schema_version');
    }),
  ];

  for (const key of ['note_key', 'attachment_key']) {
    checks.push(await scenario(`chunks.${key} accepts text and NULL for older passages`, async () => {
      const column = chunks.find(c => c.name === key);
      assertTrue(column, `chunks.${key} missing`);
      assertEq(column.type.toUpperCase(), 'TEXT', `chunks.${key} type`);
      assertEq(Number(column.notnull), 0, `chunks.${key} must be nullable`);
    }));
  }
  return checks;
}

// Keep the original runner ID.
selfTest.register('task-37b-schema-v9', checkCurrentSchema);
