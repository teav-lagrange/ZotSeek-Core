import assert from 'node:assert/strict';
import type { ZoteroStub } from './zotero-stub';
import type { DatabaseSync } from './sqlite-db';

/** Distinguish the book filter from keyword and collection searches. */
export class SearchConditions {
  libraryID?: number;
  conditions = new Map<string, string>();

  addCondition(field: string, operation: string, value?: string) {
    // Library and collection enumeration also use "itemType isNot book".
    if (field === 'itemType' && operation !== 'is') return;
    if (field === 'includeDeleted') assert.equal(operation, 'true');
    this.conditions.set(field, value ?? operation);
  }

  get books() {
    if (this.conditions.get('itemType') !== 'book') return false;
    assert.ok(this.conditions.has('includeDeleted'));
    return true;
  }
}

/** Keep the probe's state transactional and independent of the cached Items.get() object. */
export function installItemProbe(z: ZoteroStub, db: DatabaseSync) {
  db.exec('CREATE TABLE hostItems(id INTEGER PRIMARY KEY, libraryID, key, deleted)');
  const reads: Array<[number, string]> = [];
  z.Item = class {
    libraryID!: number;
    key!: string;
    id: number | null = null;
    deleted = false;
    async loadPrimaryData(reload: boolean) {
      assert.equal(reload, true);
      assert.equal(z.DB.inTransaction(), true);
      const [row] = db.prepare('SELECT id, deleted FROM hostItems WHERE libraryID = ? AND key = ?')
        .all(this.libraryID, this.key);
      reads.push([this.libraryID, this.key]);
      if (!row) return;
      this.id = row.id;
      this.deleted = !!row.deleted;
    }
  };
  return reads;
}
