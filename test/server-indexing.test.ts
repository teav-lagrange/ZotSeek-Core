import { openTestStore } from './helpers/sqlite-db';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IndexingEngine } from './helpers/v33/indexing-engine';
import { getActiveModelId } from '../src/core/model-registry';
import {
  ServerEmbeddingClient, ServerTimeoutError, ServerUnavailableError, embeddingTimeoutMs,
} from '../src/core/server-embedding-client';

const cfg = { baseUrl: 'http://127.0.0.1:8000', serverModelName: 'synthetic' };

async function fixture(groups: string[][], respond: (input: string[]) => number) {
  const { store, zotero, db } = await openTestStore();
  const model = getActiveModelId();
  const calls: string[][] = [];
  const progress: number[] = [];
  const items = groups.map((_, i) => ({ id: i + 1, key: 'ARTICLE' + i, libraryID: 1 }));
  zotero.Libraries.get = () => ({ libraryType: 'user' });
  zotero.Items.get = (id: number) => items[id-1];
  const client = new ServerEmbeddingClient(cfg, async (_url, init) => {
    const input: string[] = JSON.parse(String(init?.body)).input;
    calls.push(input);
    const status = respond(input);
    if (status !== 200) return new Response('input rejected', { status });
    const data = input.map((s, index) => ({index, embedding:[s.length, 1]})).reverse();
    return Response.json({data});
  });
  const engine = new IndexingEngine({
    async init() {}, getModelId: () => model, isServerBacked: () => true,
    async embedDocuments(texts) { return client.embed(texts, 0); },
    async embed() { throw Error('unexpected worker fallback'); },
    async setModel() { throw Error('unexpected switch'); },
  }, {
    async extractChunksFromItems() {
      return items.map((item, i) => ({
        itemId: item.id, libraryId: 1, itemKey: item.key, title: item.key, abstract: '',
        contentHash: 'editing', pagesIndexed: 0, pagesTotal: 0, wasTruncated: false,
        chunks: groups[i].map((text,index) => ({index, text, type:'summary' as const})),
      }));
    },
  });
  const run = () => engine.run(() => engine.process(store, {info(){},warn(){}}, items, model, {
    kind:'auto', mode:'abstract', onProgress(_, n) { progress.push(n); },
  }, () => {}));
  return { calls, progress, run, store, db, model };
}

test('rejected input is isolated, old coverage is retained and unrelated papers commit', async () => {
  const f = await fixture([['old edited','bad'],['short','longer'],['partial','bad'],['bad']],
    input => input.includes('bad') ? 400 : 200);
  await f.store.put({
    libraryKey:'user', itemKey:'ARTICLE0', title:'Original', embedding:[1, 0], textSource:'summary',
    chunkIndex: 0, chunkText:'Original text', modelId:f.model, indexedAt:'2026-01-01', contentHash:'old',
  });
  const result = await f.run();
  assert.equal(result.failed, 3);
  assert.equal(result.recorded, 1);
  assert.ok(f.calls.length <= 13);
  assert.equal(f.progress.at(-1), 7);
  assert.ok(f.progress.every((n,i) => !i || n >= f.progress[i-1]));
  const rows = await f.store.getAll();
  assert.deepEqual(rows.map(r => [r.itemKey,r.chunkText,r.embedding]), [
    ['ARTICLE0','Original text',[1,0]], ['ARTICLE1','short',[5,1]],
    ['ARTICLE1','longer',[6,1]], ['ARTICLE2','partial',[7,1]],
  ]);
  assert.equal(await f.store.isIndexedByIdentity('user', 'ARTICLE2'), false);
  assert.equal(await f.store.isIndexedByIdentity('user', 'ARTICLE3'), false);
  assert.equal(await f.store.needsReindexByIdentity('user', 'ARTICLE0', 'old', f.model), false);
});

test('a responsive server has time for 32 inputs and a timed out group shrinks', async () => {
  assert.ok(embeddingTimeoutMs(32) > 32 * 1500);
  assert.equal(embeddingTimeoutMs(1), 30000);
  assert.equal(embeddingTimeoutMs(1000), embeddingTimeoutMs(32));
  const texts = Array.from({length:32}, (_,i) => 'input ' + i);
  const f = await fixture([texts], input => {
    if (input.length > 16) throw new ServerTimeoutError(64000);
    return 200;
  });
  assert.equal((await f.run()).chunks, 32);
  assert.deepEqual(f.calls.map(c=>c.length), [32,16,16]);
  assert.deepEqual((await f.store.getAll()).map(r=>r.chunkText), texts);
});

test('offline, authorization, rate and persistent timeout errors abort without per-text retries', async () => {
  for (const status of [0,401,403,429,500,-1]) {
    const f = await fixture([Array(32).fill('passage')], () => {
      if (!status) throw Error('offline');
      if (status === -1) throw new ServerTimeoutError(30000);
      return status;
    });
    if (status === -1) await assert.rejects(f.run(), ServerTimeoutError);
    else if (!status || status === 500) await assert.rejects(f.run(), ServerUnavailableError);
    else await assert.rejects(f.run(), new RegExp('HTTP ' + status));
    assert.deepEqual(f.calls.map(c=>c.length), status === -1 ? [32,16,8] : [32]);
    assert.deepEqual(await f.store.getAll(), []);
  }
});
