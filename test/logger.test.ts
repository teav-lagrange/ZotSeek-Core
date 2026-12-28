import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Logger } from '../src/utils/logger';

test('native diagnostics route each message once and preserve the original error', () => {
  const traces: string[] = [], warnings: string[] = [], errors: Error[] = [];
  const log = new Logger('Search', () => ({
    debug: m => traces.push(m), warn: m => warnings.push(m), logError: e => errors.push(e),
  }));
  const cause = Error('locked');
  log.debug('ready');
  log.info(3, 'items');
  log.warn('slow');
  log.error('write failed', cause);
  assert.deepEqual(traces, ['[ZotSeek:Search] [DEBUG] ready', '[ZotSeek:Search] [INFO] 3 items']);
  assert.deepEqual(warnings, ['[ZotSeek:Search] [WARN] slow']);
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as any).cause, cause);
  assert.ok(errors[0].stack!.includes(cause.stack!));
});

test('logging tolerates cycles, inaccessible objects and shutdown without revealing sensitive fields', () => {
  let printed = '';
  const log = new Logger('ZotSeek', () => ({ debug: m => { printed = m; } }));
  const data: any = { apiKey: 'secret', query: 'secret', title: 'secret' };
  data.self = data;
  log.warn(data, { get bad() { throw Error('dead object'); } });
  assert.match(printed, /circular.*unprintable/);
  assert.doesNotMatch(printed, /secret/);
  new Logger('test', () => null).error('absent');
  new Logger('test', () => { throw Error('shutdown'); }).debug('shutdown');
});
