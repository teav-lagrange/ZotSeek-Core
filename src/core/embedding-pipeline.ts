/**
 * Embedding Pipeline - Generate embeddings for semantic search
 *
 * Uses ChromeWorker + Transformers.js for high quality neural embeddings.
 */

import { Logger } from '../utils/logger';
import { getActiveModel, getModel, ModelConfig, modelBasePath, setActiveModelId, applyPrefix,
  requiresLocalFiles, missingModelMessage, brokenSubstitutionMessage, legacyLocationMessage,
  ModelLocation } from './model-registry';
import { findModelLocation, ensureModelsResourceSubstitution } from './model-download';
import { ServerEmbeddingClient } from './server-embedding-client';

declare const ChromeWorker: any;

export interface EmbeddingResult {
  embedding: number[];
  modelId: string;
  processingTimeMs: number;
}

export interface EmbeddingProgress {
  current: number;
  total: number;
  currentTitle: string;
  status: 'loading' | 'processing' | 'done' | 'error';
}

export type ProgressCallback = (progress: EmbeddingProgress) => void;

type EmbeddingWorker = Pick<Worker, 'onmessage' | 'onerror' | 'postMessage' | 'terminate'>;

interface PipelineDependencies {
  createWorker?: (url: string) => EmbeddingWorker;
  locateModel?: typeof findModelLocation;
  send?: typeof fetch;
  initTimeoutMs?: number;
}

/**
 * Embedding Pipeline with ChromeWorker support
 */
export class EmbeddingPipeline {
  private logger: Logger;
  private model: ModelConfig = getActiveModel();
  private worker: EmbeddingWorker | null = null;
  private serverClient: ServerEmbeddingClient | null = null;
  private workerReady = false;
  private pendingJobs = new Map<string, { resolve(result: EmbeddingResult): void; reject(error: Error): void }>();
  private stopped = false;
  private generation = 0;
  private rejectInit?: (error: Error) => void;
  private initTimer?: ReturnType<typeof setTimeout>;
  private ready = false;
  // In-flight init() promise so N concurrent cold-start callers share a single
  // worker creation instead of each spawning (and leaking) their own. Cleared
  // on failure so a later call can retry.
  private initPromise: Promise<void> | null = null;
  // Bounded recovery attempts so a permanently-broken worker doesn't loop forever
  // within a single embed() call. Resets on every successful embed.
  private consecutiveRecoveries = 0;
  private static MAX_RECOVERIES_PER_EMBED = 2;

  // Time allowed for the worker to report ready. Covers reading the model
  // off disk and initialising the WASM runtime, both of which scale with
  // model size and disk speed.
  private static WORKER_INIT_TIMEOUT_MS = 30000;

  // Which of the two download directories the active model was found in, so the
  // worker is pointed at the matching resource:// host. Null for bundled and
  // server models, which are not in either.
  private modelLocation: ModelLocation | null = null;

  constructor(private readonly deps: PipelineDependencies = {}) {
    this.logger = new Logger('EmbeddingPipeline');
  }

  private checkActive(generation = this.generation): void {
    if (this.stopped) throw new Error('Embedding pipeline shut down');
    if (generation !== this.generation) throw new Error('Pipeline reset');
  }

  /**
   * Initialize the embedding pipeline
   */
  async init(): Promise<void> {
    this.checkActive();
    if (this.ready) return;
    if (this.initPromise) return this.initPromise;
    const generation = this.generation;
    this.model = getActiveModel();

    this.initPromise = (async () => {
      if (this.model.runtime === 'server') {
        this.logger.info(`Initializing server-backed embedding pipeline (${this.model.baseUrl})`);
        this.checkActive(generation);
        await this.initServerClient();  // Will throw on failure (unreachable / dimension mismatch)
      } else {
        // Downloaded models resolve over resource://zotseek-models/. If the
        // files are absent, Transformers.js fails with its own wording naming
        // that URL, which does not tell the user a download is needed or where
        // to start one. Nothing else in the load path checks, because
        // ensureModelDownloaded() is only ever called from the preferences UI.
        if (requiresLocalFiles(this.model)) {
          // A filesystem lookup can outlive the plugin, particularly on a
          // disconnected volume. Stop waiting without installing a late mapping.
          const location = await new Promise<ModelLocation | null>((resolve, reject) => {
            this.rejectInit = reject;
            (this.deps.locateModel ?? findModelLocation)(this.model).then(resolve, reject);
          });
          this.checkActive(generation);
          this.modelLocation = location;
          if (this.modelLocation === null) {
            this.logger.error(`Model files missing for "${this.model.id}"; refusing to start the worker`);
            throw new Error(missingModelMessage(this.model));
          }
          if (this.modelLocation === 'legacy') {
            // Loads fine from a local data folder, hangs from a network one
            // (issue #24). Not fatal, so say it once rather than refuse.
            this.logger.warn(legacyLocationMessage(this.model));
          }
          const reason = ensureModelsResourceSubstitution();
          if (reason !== null) {
            this.logger.error(`resource:// mapping unusable for "${this.model.id}": ${reason}`);
            throw new Error(brokenSubstitutionMessage(this.model, reason));
          }
        }
        this.logger.info('Initializing embedding pipeline with Transformers.js');
        await this.initWorker(generation);
      }
      this.checkActive(generation);
      this.ready = true;
      if (this.workerReady) this.logger.info('Using Transformers.js via ChromeWorker');
    })();
    const thisAttempt = this.initPromise;
    try {
      await thisAttempt;
      this.checkActive(generation);
    } catch (e) {
      // Reset so a later call can retry; a failed init must not poison retries.
      if (this.initPromise === thisAttempt) this.release(new Error('Embedding initialization failed'));
      throw e;
    } finally {
      if (this.initPromise === thisAttempt) {
        this.rejectInit = undefined;
        clearTimeout(this.initTimer);
        this.initTimer = undefined;
      }
    }
  }

  /**
   * Initialize ChromeWorker for Transformers.js
   */
  private async initWorker(generation: number): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        // Get worker script path
        const workerPath = 'chrome://zotseek/content/scripts/embedding-worker.js';

        this.logger.info(`Creating ChromeWorker: ${workerPath}`);
        this.checkActive(generation);
        const worker = this.worker = this.deps.createWorker
          ? this.deps.createWorker(workerPath) : new ChromeWorker(workerPath);

        this.rejectInit = reject;
        const timeoutMs = this.deps.initTimeoutMs ?? EmbeddingPipeline.WORKER_INIT_TIMEOUT_MS;
        this.initTimer = setTimeout(() => {
          // Name the model and its size: a timeout on a 570 MB model on a slow
          // disk means something different from one on a bundled model, and the
          // bare message made issue #24 impossible to triage from the report.
          reject(new Error(
            `Worker initialization timeout after ${timeoutMs / 1000}s ` +
            `loading "${this.model.label}" (${this.model.approxSizeMB} MB, ${this.model.bundled ? 'bundled' : 'downloaded'})`,
          ));
        }, timeoutMs);

        worker.onmessage = (event: any) => {
          if (worker !== this.worker) return;
          const { type, status, jobId, error, embedding, modelId, processingTimeMs, message, level, data } = event.data;

          if (type === 'log') {
            // Handle log messages from worker
            const logMessage = data ? `${message} - ${JSON.stringify(data)}` : message;
            switch(level) {
              case 'error':
                this.logger.error(logMessage);
                break;
              case 'warn':
                this.logger.warn(logMessage);
                break;
              case 'info':
              default:
                this.logger.info(logMessage);
                break;
            }
          } else if (type === 'status') {
            // Only log important status updates, suppress repetitive loading progress
            if (status !== 'loading' || !message?.includes('Loading model:')) {
              this.logger.info(`Worker status: ${status} - ${message}`);
            }
            if (status === 'ready' && worker === this.worker) {
              this.workerReady = true;
              resolve();
            }
          } else if (type === 'error') {
            this.logger.error(`Worker error: ${error}`);
            if (jobId && this.pendingJobs.has(jobId)) {
              const job = this.pendingJobs.get(jobId)!;
              job.reject(new Error(error));
            } else {
              reject(new Error(error));
            }
          } else if (type === 'embedding' && jobId) {
            const job = this.pendingJobs.get(jobId);
            if (job) {
              job.resolve({ embedding, modelId, processingTimeMs });
            }
          }
        };

        worker.onerror = (event: any) => {
          if (worker !== this.worker) return;
          // Extract detailed error info from ErrorEvent
          const errorInfo = {
            message: event.message || 'Unknown error',
            filename: event.filename || 'unknown',
            lineno: event.lineno || 0,
            colno: event.colno || 0,
            error: event.error?.toString() || event.error?.message || 'No error details',
          };
          this.logger.error(`Worker error: ${errorInfo.message} at ${errorInfo.filename}:${errorInfo.lineno}:${errorInfo.colno}`);
          this.logger.error(`Error details: ${errorInfo.error}`);

          // Mark the worker as dead so embed() will trigger recovery.
          // Reject any in-flight jobs with a recoverable error code so the
          // caller knows to retry rather than treat as permanent failure.
          this.workerReady = false;
          for (const job of this.pendingJobs.values()) {
            job.reject(new Error('WORKER_DIED'));
          }

          reject(new Error(`Worker failed: ${errorInfo.message}`));
        };

        worker.postMessage({
          type: 'init',
          model: {
            modelId: this.model.id,
            hfPath: this.model.hfPath,
            pooling: this.model.pooling,
            normalize: this.model.normalize,
            queryPrefix: this.model.queryPrefix,
            docPrefix: this.model.docPrefix,
            basePath: modelBasePath(this.model, this.modelLocation ?? 'profile'),
            // Worker threads cannot read Zotero prefs; resolve the WebGPU
            // opt-in here and ship it with the init message.
            webgpu: this.isWebGPUEnabled(),
          },
        });

      } catch (error) {
        this.logger.error('Failed to create ChromeWorker:', error);
        reject(error);
      }
    });
  }

  /**
   * Initialize the server-backed branch: build the client and probe once to
   * (a) verify the server is reachable and (b) confirm the dimensions still
   * match what this model was configured with. A mismatch means the user
   * swapped the model behind the same name: indexing under the stored
   * model_id would corrupt the vector space, so we refuse.
   */
  private async initServerClient(): Promise<void> {
    const { baseUrl, serverModelName, apiKey } = this.model;
    if (!baseUrl || !serverModelName) {
      throw new Error(`Server model '${this.model.id}' is missing its server configuration`);
    }
    const client = new ServerEmbeddingClient({ baseUrl, serverModelName, apiKey }, this.deps.send);
    this.serverClient = client; // Shutdown also owns an in-flight probe.
    const dims = await client.probe();
    if (dims !== this.model.dimensions) {
      throw new Error(
        `Server model '${serverModelName}' now returns ${dims}-dimensional embeddings, ` +
        `but this ZotSeek model was added with ${this.model.dimensions}. ` +
        `The model behind this name has changed: remove and re-add it in ZotSeek settings ` +
        `(a re-index will be required).`
      );
    }
  }

  /**
   * Generate embedding for text using worker
   * @param text - Text to embed
   * @param kind - 'query' for search queries, 'doc' for documents
   */
  private async embedWithWorker(text: string, kind: 'query' | 'doc' = 'doc'): Promise<EmbeddingResult> {
    return new Promise((resolve, reject) => {
      const jobId = Math.random().toString(36).substring(2, 15);

      // Include first-run WASM compilation, but never keep a timer alive
      // after the worker replies, fails, or is stopped.
      const timer = setTimeout(() => fail(new Error('Embedding timeout')), 60000);
      const finish = () => {
        clearTimeout(timer);
        this.pendingJobs.delete(jobId);
      };
      const fail = (error: Error) => { finish(); reject(error); };
      this.pendingJobs.set(jobId, {
        resolve: result => { finish(); resolve(result); },
        reject: fail,
      });
      try {
        if (!this.worker) throw new Error('WORKER_DIED');
        this.worker.postMessage({ type: 'embed', jobId, data: { text, kind } });
      } catch (error) {
        finish();
        reject(error);
      }
    });
  }

  /**
   * Generate embedding for a single text
   * @param text - Text to embed
   * @param kind - 'query' for search queries, 'doc' for documents
   *
   * Resilient against worker death: if the ChromeWorker has crashed (sleep,
   * OOM, parent process recycled the worker process), this method silently
   * tears it down and re-initialises before retrying. Bounded by
   * MAX_RECOVERIES_PER_EMBED to prevent an infinite loop on a permanently
   * broken state.
   */
  async embed(text: string, kind: 'query' | 'doc' = 'doc'): Promise<EmbeddingResult> {
    const generation = this.generation;
    if (!this.ready) {
      await this.init();
    }
    this.checkActive(generation);
    if (this.model.runtime === 'server') {
      if (!this.serverClient) await this.init();
      const start = Date.now();
      const prefixed = applyPrefix(text, kind, this.model);
      // Search queries fail fast (1 retry); documents get the full backoff (3).
      const retries = kind === 'query' ? 1 : 3;
      const [embedding] = await this.serverClient!.embed([prefixed], retries);
      this.checkActive(generation);
      return { embedding, modelId: this.model.id, processingTimeMs: Date.now() - start };
    }
    for (let attempt = 0; ; attempt++) {
      if (!this.ready || !this.workerReady) {
        await this.recoverWorker();
        this.checkActive(generation);
      }
      try {
        const result = await this.embedWithWorker(text, kind);
        this.checkActive(generation);
        this.consecutiveRecoveries = 0;
        return result;
      } catch (e: any) {
        this.checkActive(generation);
        const isWorkerDeath = e?.message === 'WORKER_DIED' || !this.workerReady;
        if (!isWorkerDeath) throw e;
        if (attempt >= EmbeddingPipeline.MAX_RECOVERIES_PER_EMBED) {
          throw new Error(
            `Embedding worker died and could not be recovered after ${attempt + 1} attempts`
          );
        }
        this.consecutiveRecoveries++;
        this.logger.warn(
          `Embedding worker died - attempting recovery (${this.consecutiveRecoveries} total)`
        );
        // Loop: recoverWorker() will run at the top of the next iteration.
      }
    }
  }

  /**
   * Tear down the current worker (if any) and re-initialise. Used both for
   * the first init and for recovery after a worker crash.
   */
  private async recoverWorker(): Promise<void> {
    // Concurrent callers must share the first caller's replacement worker.
    if (this.ready) this.release(new Error('WORKER_DIED'));
    await this.init();
  }

  /**
   * Convenience method for embedding search queries
   * Uses the model's query prefix for better retrieval
   */
  async embedQuery(query: string): Promise<EmbeddingResult> {
    return this.embed(query, 'query');
  }

  /**
   * Convenience method for embedding documents
   * Uses the model's document prefix for better retrieval
   */
  async embedDocument(text: string): Promise<EmbeddingResult> {
    return this.embed(text, 'doc');
  }

  /** True when the active model runs on a local inference server. */
  isServerBacked(): boolean {
    return getActiveModel().runtime === 'server';
  }

  /**
   * Batched document embedding: server runtime only. This is where the
   * native Metal/CUDA speedup materializes: one HTTP request carries many
   * chunks instead of one. Prefixes are applied here; pass raw chunk text.
   */
  async embedDocuments(texts: string[]): Promise<number[][]> {
    const generation = this.generation;
    if (!this.ready) await this.init();
    this.checkActive(generation);
    if (this.model.runtime !== 'server' || !this.serverClient) {
      throw new Error('embedDocuments is only available with a server-backed model');
    }
    const prefixed = texts.map(t => applyPrefix(t, 'doc', this.model));
    const vectors = await this.serverClient.embed(prefixed);
    this.checkActive(generation);
    return vectors;
  }

  /**
   * Check if pipeline is ready
   */
  isReady(): boolean {
    return this.ready;
  }

  /**
   * Whether the user opted into the experimental WebGPU path.
   * Default false: on Firefox 153 (Zotero 11) WebGPU is measurably slower
   * than the multithreaded WASM path for embedding workloads, and the GPU
   * path additionally requires fp16 weights that are not bundled.
   */
  private isWebGPUEnabled(): boolean {
    try {
      const Z = (globalThis as any).Zotero;
      return Z?.Prefs?.get('zotseek.webgpu.enabled', true) === true;
    } catch {
      return false;
    }
  }

  /**
   * Reset pipeline to force re-initialization with new settings
   */
  reset(): void {
    if (this.stopped) return;
    this.logger.info('Resetting embedding pipeline');
    this.generation++;
    this.consecutiveRecoveries = 0;
    this.release(new Error('Pipeline reset'));
  }

  /** Terminal for this plugin instance, unlike a model switch or a crash. */
  shutdown(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.release(new Error('Embedding pipeline shut down'));
  }

  private release(error: Error): void {
    this.ready = false;
    this.workerReady = false;
    this.initPromise = null;
    this.rejectInit?.(error);
    this.rejectInit = undefined;
    clearTimeout(this.initTimer);
    this.initTimer = undefined;
    for (const job of this.pendingJobs.values()) job.reject(error);
    if (this.worker) {
      const worker = this.worker;
      this.worker = null;
      try { worker.onmessage = worker.onerror = null; } catch { /* worker context already gone */ }
      try { worker.terminate(); } catch { /* already stopped */ }
    }
    this.serverClient?.shutdown(error);
    this.serverClient = null;
  }

  /**
   * Switch to a different embedding model, tearing down and re-initialising
   * the worker. If modelId is unknown, falls back to the active model from prefs.
   */
  async setModel(modelId: string): Promise<void> {
    this.checkActive();
    const found = getModel(modelId);
    if (!found) {
      this.logger.warn(`setModel: unknown model id '${modelId}', keeping active model`);
      return;
    }
    if (found.id === this.model.id && this.ready && this.workerReady) return;
    this.logger.info(`Switching embedding model to ${found.id}`);
    // The active model is defined by the pref; init() reads it via getActiveModel().
    // Persist it here so the worker reload picks up the requested model.
    setActiveModelId(found.id);
    this.reset();
    await this.init();
  }

  /**
   * Get current model ID
   */
  getModelId(): string {
    return this.model.id;
  }

  /**
   * Get model info
   */
  getModelInfo(): { id: string; dimensions: number; description: string } {
    return {
      id: this.model.id,
      dimensions: this.model.dimensions,
      description: `${this.model.label} (${this.model.dimensions} dims)`,
    };
  }

  /**
   * Cleanup worker
   */
  destroy(): void {
    this.reset();
  }
}

// Singleton instance
export const embeddingPipeline = new EmbeddingPipeline();
