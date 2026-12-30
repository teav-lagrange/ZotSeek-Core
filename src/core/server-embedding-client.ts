/**
 * HTTP client for a local OpenAI-compatible inference server (issue #42).
 *
 * One implementation covers LM Studio, Ollama, llama.cpp server and vLLM,
 * all of which expose POST /v1/embeddings and GET /v1/models on localhost.
 * Every request URL is re-validated as loopback-only (see loopback-url.ts).
 */

import { assertLoopbackUrl } from './loopback-url';

declare const Zotero: any;

// Plugin main-thread sandbox (bootstrap loadSubScript) has fetch and URL but
// lacks the AbortController DOM global. Resolve it once, borrowing from the
// main window when the bare global is missing (see CLAUDE.md pitfall).
let abortControllerCtor: any | undefined;
function getAbortControllerCtor(): any | null {
  if (abortControllerCtor !== undefined) return abortControllerCtor;
  if (typeof AbortController !== 'undefined') {
    abortControllerCtor = AbortController;
  } else {
    try {
      const win = Zotero.getMainWindow?.();
      abortControllerCtor = win?.AbortController || null;
    } catch {
      abortControllerCtor = null;
    }
  }
  return abortControllerCtor;
}

export interface ServerClientConfig {
  baseUrl: string;
  serverModelName: string;
  apiKey?: string;
}

export class ServerUnavailableError extends Error {
  code = 'SERVER_UNAVAILABLE' as const;
  constructor(public baseUrl: string, detail: string) {
    super(
      `Local inference server unreachable at ${baseUrl} (${detail}). ` +
      `Start the server or switch the embedding model in ZotSeek settings.`
    );
    this.name = 'ServerUnavailableError';
  }
}

/** Only these responses can identify a bad text or an oversized submission.
 * Do not include echoed document text from the server in error messages. */
export class ServerInputError extends Error {
  constructor(readonly status: number) {
    super(`Inference server rejected the input (HTTP ${status}).`);
  }
}

export class ServerTimeoutError extends Error {
  constructor(ms: number) {
    super(`Local inference server did not finish within ${ms / 1000} seconds. Check server load.`);
  }
}

// Backoff between retry attempts for network errors and 5xx responses.
const RETRY_DELAYS_MS = [2000, 5000, 15000];
const REQUEST_TIMEOUT_MS = 30000;

// Give a full group time to run on a slow CPU while keeping a finite deadline.
export function embeddingTimeoutMs(count: number): number {
  return Math.max(REQUEST_TIMEOUT_MS, Math.min(32, count) * 2000);
}

export class ServerEmbeddingClient {
  private stopped?: Error;
  private pending = new Set<(error: Error) => void>();

  constructor(private cfg: ServerClientConfig, private send: typeof fetch = (url, init) => fetch(url, init)) {}

  /** Stop this client's requests and retry delays, including a model probe. */
  shutdown(error = new Error('Embedding client shut down')): void {
    if (this.stopped) return;
    this.stopped = error;
    for (const cancel of this.pending) cancel(error);
    this.pending.clear();
  }

  private waitBeforeRetry(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const cancel = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => {
        this.pending.delete(cancel);
        resolve();
      }, ms);
      this.pending.add(cancel);
    });
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.apiKey) h['Authorization'] = `Bearer ${this.cfg.apiKey}`;
    return h;
  }

  /** One HTTP round-trip. Throws Error with .status for HTTP errors. */
  private async request(path: string, init: { method: string; body?: string }, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
    if (this.stopped) throw this.stopped;
    // Loopback validation at request time: the privacy gate, no override.
    const url = assertLoopbackUrl(new URL(path, this.cfg.baseUrl).href);
    const AC = getAbortControllerCtor();
    const ctrl = AC ? new AC() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel!: (error: Error) => void;
    const deadline = new Promise<never>((_, reject) => {
      cancel = error => {
        clearTimeout(timer);
        reject(error);
        try { ctrl?.abort(); } catch { /* the window that supplied the controller may be gone */ }
      };
      this.pending.add(cancel);
      timer = setTimeout(() => cancel(new ServerTimeoutError(timeoutMs)), timeoutMs);
    });
    try {
      const read = async () => {
        const resp = await this.send(url.href, {
          ...init, headers: this.headers(), redirect: 'error',
          ...(ctrl ? { signal: ctrl.signal } : {}),
        });
        if (!resp.ok) {
          if ([400, 413, 422].includes(resp.status)) throw new ServerInputError(resp.status);
          throw Object.assign(new Error(`HTTP ${resp.status}`), { status: resp.status });
        }
        return resp.json();
      };
      // The deadline covers the response body too, even without AbortController.
      return await Promise.race([read(), deadline]);
    } finally {
      clearTimeout(timer);
      this.pending.delete(cancel);
    }
  }

  /** Model ids the server offers, for the settings dropdown. */
  async listModels(): Promise<string[]> {
    const json = await this.request('/v1/models', { method: 'GET' }, 10000);
    return (Array.isArray(json?.data) ? json.data : []).map((m: any) => String(m.id));
  }

  /** Test embed; returns the embedding dimensions the server produces. */
  async probe(): Promise<number> {
    const out = await this.embed(['zotseek probe'], 0);
    return out[0]?.length || 0;
  }

  /**
   * Embed a batch of texts (caller applies task prefixes first).
   * Retry network and 5xx errors with backoff. A caller with item identities
   * can split rejected inputs or slow batches without retrying the same group.
   */
  async embed(texts: string[], retries = 3): Promise<number[][]> {
    let lastErr: any;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (this.stopped) throw this.stopped;
      if (attempt > 0) {
        const delay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
        await this.waitBeforeRetry(delay);
      }
      try {
        const json = await this.request('/v1/embeddings', {
          method: 'POST',
          body: JSON.stringify({ model: this.cfg.serverModelName, input: texts }),
        }, embeddingTimeoutMs(texts.length));
        const data = Array.isArray(json?.data) ? [...json.data] : [];
        if (data.length !== texts.length) {
          const err: any = new Error(`server returned ${data.length} embeddings for ${texts.length} inputs`);
          err.status = 500; // treat as transient server misbehaviour
          throw err;
        }
        data.sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0));
        return data.map((d: any) => d.embedding as number[]);
      } catch (e: any) {
        if (this.stopped) throw this.stopped;
        // Loopback-validation errors must propagate untouched (never
        // retried, never wrapped as "unavailable"): validation errors carry
        // code LOOPBACK_REJECTED (see loopback-url.ts).
        if (e instanceof ServerInputError || e instanceof ServerTimeoutError || e?.code === 'LOOPBACK_REJECTED') {
          throw e;
        }
        const status = e?.status;
        if (typeof status === 'number' && status >= 400 && status < 500) {
          throw new Error(
            `Inference server rejected the request (${e.message}). ` +
            `Check the model name and server configuration.`
          );
        }
        lastErr = e; // Network errors and 5xx get bounded retries.
      }
    }
    throw new ServerUnavailableError(this.cfg.baseUrl, lastErr?.message || 'no response');
  }
}
