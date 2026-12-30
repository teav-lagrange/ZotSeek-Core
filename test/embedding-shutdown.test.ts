import { installZoteroStub } from './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EmbeddingPipeline } from '../src/core/embedding-pipeline';

const stopped = /Embedding pipeline shut down/;
const timers = () => process.getActiveResourcesInfo().filter(type => type === 'Timeout').length;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

class TestWorker {
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  jobs: string[] = [];
  terminations = 0;
  postMessage(message: any) {
    if (message.type === 'embed') this.jobs.push(message.jobId);
  }
  terminate() { this.terminations++; }
  ready() { this.onmessage?.({ data: { type: 'status', status: 'ready' } }); }
  reply(jobId: string) {
    this.onmessage?.({ data: { type: 'embedding', jobId, embedding: [1, 0] } });
  }
}

function local(initTimeoutMs?: number) {
  const z = installZoteroStub();
  const workers: TestWorker[] = [];
  const pipeline = new EmbeddingPipeline({
    initTimeoutMs,
    createWorker() {
      const worker = new TestWorker();
      workers.push(worker);
      return worker;
    },
  });
  return { pipeline, workers, z };
}

test('shutdown rejects shared startup, ignores queued worker events and cannot be undone', async () => {
  const { pipeline, workers, z } = local();
  const baseline = timers();
  const pending = [pipeline.init(), pipeline.embedQuery('cold query')];
  assert.equal(workers.length, 1);
  const worker = workers[0];
  const late = worker.onmessage!;
  pipeline.shutdown();
  pipeline.shutdown();
  assert.equal(worker.terminations, 1);
  assert.equal(timers(), baseline);
  late({ data: { type: 'status', status: 'ready' } });
  await Promise.all(pending.map(job => assert.rejects(job, stopped)));
  pipeline.reset();
  await assert.rejects(pipeline.init(), stopped);
  await assert.rejects(pipeline.embedDocument('late'), stopped);
  await assert.rejects(pipeline.embedDocuments(['late']), stopped);
  await assert.rejects(pipeline.setModel('bge-m3'), stopped);
  assert.equal(z.prefs.has('zotseek.embeddingModel'), false);
  assert.equal(workers.length, 1);
  assert.equal(pipeline.isReady(), false);
});

test('shutdown stops waiting for a model lookup without creating a late worker', async () => {
  installZoteroStub({ 'zotseek.embeddingModel': 'bge-m3' });
  let release!: () => void;
  let created = 0;
  const pipeline = new EmbeddingPipeline({
    locateModel: () => new Promise(resolve => { release = () => resolve('profile'); }),
    createWorker() { created++; return new TestWorker(); },
  });
  const started = pipeline.init();
  pipeline.shutdown();
  await assert.rejects(started, stopped);
  release();
  await tick();
  assert.equal(created, 0);
  assert.equal(pipeline.isReady(), false);
});

test('shutdown between the ready message and its continuation wins', async () => {
  const { pipeline, workers } = local();
  const started = pipeline.init();
  workers[0].ready();
  pipeline.shutdown();
  await assert.rejects(started, stopped);
  assert.equal(pipeline.isReady(), false);
  assert.equal(workers[0].terminations, 1);
});

test('reset during startup cannot tear down the new worker when the old startup rejects', async () => {
  const { pipeline, workers } = local();
  const old = pipeline.init();
  pipeline.reset();
  const replacement = pipeline.init();
  workers[1].ready();
  await assert.rejects(old, /Pipeline reset/);
  await replacement;
  assert.equal(pipeline.isReady(), true);
  assert.deepEqual(workers.map(w => w.terminations), [1, 0]);
  pipeline.shutdown();
});

test('shutdown rejects every pending job, including a queued reply, without crash recovery', async () => {
  const { pipeline, workers } = local();
  const baseline = timers();
  const starting = pipeline.init();
  const [worker] = workers;
  worker.ready();
  await starting;
  const jobs = [pipeline.embedQuery('one'), pipeline.embed('two'), pipeline.embed('three')];
  assert.equal(worker.jobs.length, 3);
  worker.reply(worker.jobs[0]);
  pipeline.shutdown();
  assert.equal(worker.terminations, 1);
  assert.equal(timers(), baseline);
  await Promise.all(jobs.map(job => assert.rejects(job, stopped)));
  assert.equal(workers.length, 1);
  assert.equal(pipeline.isReady(), false);
});

test('a startup timeout disposes only its worker and allows a healthy retry', async () => {
  const { pipeline, workers } = local(5);
  const baseline = timers();
  await assert.rejects(pipeline.init(), /Worker initialization timeout/);
  assert.equal(workers[0].terminations, 1);
  const starting = pipeline.init();
  workers[1].ready();
  await starting;
  const job = pipeline.embedQuery('retry');
  workers[1].reply(workers[1].jobs[0]);
  assert.deepEqual((await job).embedding, [1, 0]);
  assert.equal(timers(), baseline);
  pipeline.shutdown();
});

test('concurrent jobs share a replacement worker and shutdown cancels its startup', async () => {
  const { pipeline, workers } = local();
  const starting = pipeline.init();
  workers[0].ready();
  await starting;
  const jobs = [pipeline.embed('one'), pipeline.embed('two')];
  workers[0].onerror!({ message: 'synthetic crash' });
  await tick();
  assert.equal(workers.length, 2);
  pipeline.shutdown();
  await Promise.all(jobs.map(job => assert.rejects(job, stopped)));
  assert.deepEqual(workers.map(w => w.terminations), [1, 1]);
});

for (const stage of ['probe', 'batch', 'retry delay']) {
  test('shutdown cancels the local inference server ' + stage, async () => {
    const model = {
      id: 'server:test', label: 'Test', baseUrl: 'http://127.0.0.1:1234',
      serverModelName: 'test', dimensions: 2, queryPrefix: '', docPrefix: '',
    };
    installZoteroStub({ 'zotseek.embeddingModel': model.id, 'zotseek.serverModels': JSON.stringify([model]) });
    const baseline = timers();
    let calls = 0;
    let signal: AbortSignal | undefined;
    const pipeline = new EmbeddingPipeline({
      async send(_url, init) {
        calls++;
        if (stage !== 'probe' && calls === 1) return Response.json({ data: [{ embedding: [1, 0] }] });
        if (stage === 'retry delay') throw Error('temporary connection failure');
        signal = init?.signal ?? undefined;
        // The deadline must settle even if the transport never replies to an abort.
        return new Promise<Response>(() => {});
      },
    });
    if (stage !== 'probe') await pipeline.init();
    const job = stage === 'probe' ? pipeline.init() : pipeline.embedDocuments(['article']);
    await tick();
    pipeline.shutdown();
    await assert.rejects(job, stopped);
    if (stage !== 'retry delay') assert.equal(signal?.aborted, true);
    assert.equal(calls, stage === 'probe' ? 1 : 2);
    assert.equal(timers(), baseline);
    assert.equal(pipeline.isReady(), false);
  });
}
