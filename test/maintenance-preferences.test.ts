import { readFileSync } from 'node:fs';
import './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MaintenancePreferences } from '../src/ui/maintenance-preferences';

test('v34 settings have no global mode warning or legacy cleanup action', () => {
  const xhtml = readFileSync('content/preferences.xhtml', 'utf8');
  assert.doesNotMatch(xhtml, /indexmode-warning|purge-orphans|stat-indexedmode/);
  assert.match(xhtml, /zotseek-compact-db/);
});

test('the Core API supplies localized reclaim estimates and stale arguments are cleared', async () => {
  const attrs = new Map<string,string>();
  let bytes = 0;
  const pane = new MaintenancePreferences({
    document: { getElementById: () => ({ setAttribute: attrs.set.bind(attrs), removeAttribute: attrs.delete.bind(attrs) }) },
    Zotero: { ZotSeek: { api: { getReclaimableBytes: async () => bytes } } },
  } as any, {info(){}, debug(){}, warn(){}, error(){}});
  for (const [mib,key,size] of [[9,'compactDatabase',0],[10,'reclaimMiB',10],[1536,'reclaimGiB',1.5],[0,'compactDatabase',0]] as const) {
    bytes = mib * 1024 * 1024;
    await pane.loadCompactionInfo();
    assert.equal(attrs.get('data-l10n-id'),'zotseek-pref-'+key);
    assert.equal(attrs.get('data-l10n-args'),size ? JSON.stringify({size}) : undefined);
  }
});
