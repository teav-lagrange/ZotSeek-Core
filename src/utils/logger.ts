import { getZotero } from './zotero-helper';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
type Diagnostics = {
  debug?(message: string): void;
  warn?(warning: string): void;
  logError?(error: Error): void;
};

function describe(value: unknown): string {
  try {
    if (value instanceof Error) return value.message;
    if (typeof value !== 'object' || value === null) return String(value);
    const seen = new WeakSet<object>();
    return JSON.stringify(value, (key, entry) => {
      if (/^(authorization|api[-_]?key|token|password|query|text|title)$/i.test(key)) return '[redacted]';
      if (entry && typeof entry === 'object') {
        if (seen.has(entry)) return '[circular]';
        seen.add(entry);
      }
      return entry;
    }) ?? '[unknown]';
  } catch {
    return '[unprintable]';
  }
}

/** Zotero controls debug collection. Logging must never interrupt the operation being reported. */
export class Logger {
  private readonly prefix: string;

  constructor(name: string, private readonly host: () => Diagnostics | null = getZotero) {
    this.prefix = name === 'ZotSeek' ? '[ZotSeek]' : `[ZotSeek:${name}]`;
  }

  private write(level: LogLevel, args: unknown[]): void {
    try {
      const host = this.host();
      if (!host) return;
      const message = `${this.prefix} [${level.toUpperCase()}] ${args.map(describe).join(' ')}`;
      if (level === 'error' && host.logError) {
        const cause = args.find(arg => arg instanceof Error);
        const error = new Error(message);
        if (cause instanceof Error) {
          Object.assign(error, { cause });
          if (cause.stack) error.stack = message + '\n' + cause.stack;
        }
        host.logError(error);
      } else if (level === 'warn' && host.warn) {
        host.warn(message);
      } else {
        host.debug?.(message);
      }
    } catch { /* The host may already be shutting down. */ }
  }

  debug(...args: unknown[]): void { this.write('debug', args); }
  info(...args: unknown[]): void { this.write('info', args); }
  warn(...args: unknown[]): void { this.write('warn', args); }
  error(...args: unknown[]): void { this.write('error', args); }
}

export const nativeLog = new Logger('ZotSeek');
