/** Isolated development entry. Never included by the production build. */
import { addon } from '../index';
import { selfTest } from './self-test';
// Register only suites using the current API. The old attached-database
// diagnostics must never be bundled, including in development builds.
import './suites/schema-v34';
import './suites/task-1-identity-resolver';
import './suites/task-13-search';
import './suites/mcp-server';
import './suites/task-37a-model-registry';
import './suites/task-37e-model-download';
import './suites/task-42a-loopback';
import './suites/task-42b-server-registry';
import './suites/task-42c-server-client';
import './suites/task-47-z10-db-hooks';
import './suites/task-44-hybrid-backfill';
import './suites/task-53-partial-write';
import './suites/task-53-repair';

declare const Zotero: any;

if (Zotero.Prefs.get('zotseek.devMode', true) === true) {
  Object.defineProperty(addon, '_selfTest', { value: selfTest });
}
