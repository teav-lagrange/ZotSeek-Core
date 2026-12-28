/** Isolated development entry. Never included by the production build. */
import { addon, invalidateItems, maybeOfferRepair } from '../index';
import { indexingEngine } from '../core/indexing-engine';
import { runIndexRepair, type RepairContext } from '../core/index-repair';
import { selfTest } from './self-test';
// Task suites: imported for registration side effects only.
import './suites/task-1-identity-resolver';
import './suites/task-6-write-delete';
import './suites/task-7-lookups';
import './suites/task-8-reads';
import './suites/task-9-status-map';
import './suites/task-10-housekeeping';
import './suites/task-13-search';
import './suites/mcp-server';
import './suites/task-37a-model-registry';
import './suites/task-37b-schema-v9';
import './suites/task-37c-model-aware-store';
import './suites/task-37d-partitioned-search';
import './suites/task-37e-model-download';
import './suites/task-50-note-reuse';
import './suites/task-50-note-identity';
import './suites/task-42a-loopback';
import './suites/task-42b-server-registry';
import './suites/task-42c-server-client';
import './suites/task-47-z10-db-hooks';
import './suites/task-44-hybrid-backfill';
import './suites/task-53-store';
import './suites/task-53-partial-write';
import './suites/task-53-repair';

declare const Zotero: any;

if (Zotero.Prefs.get('zotseek.devMode', true) === true) {
  Object.assign(addon, {
    _selfTest: selfTest,
    _runIndexRepair: (ctx: RepairContext) => indexingEngine.run(() => runIndexRepair(ctx, invalidateItems)),
    _maybeOfferRepair: maybeOfferRepair,
  });
}
