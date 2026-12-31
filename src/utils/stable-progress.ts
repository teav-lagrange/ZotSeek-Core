import { getString } from './locale';
import { nativeLog } from './logger';
import { attachMinimizeFollower } from './minimize-follower';
import { getZotero } from './zotero-helper';

interface ProgressOptions {
  title: string;
  /** Only operations with a cancellation checkpoint offer pause and cancel. */
  cancelCallback?: () => void;
}

const active = new Set<StableProgressWindow>();
export function closeProgressWindows(reason: 'cancel' | 'shutdown' = 'cancel'): void {
  for (const progress of active) {
    if (reason === 'shutdown') progress.close();
    else progress.cancel();
  }
}

/** One operation owns its own non-modal window. The state survives asynchronous loading. */
export class StableProgressWindow {
  private win: any;
  private doc?: Document;
  private detach?: () => void;
  private phase: 'running' | 'paused' | 'done' | 'failed' | 'cancelled' = 'running';
  private headline: string;
  private message = getString('progress-starting');
  private percent: number | null = null;
  private detail = '';
  private readonly lines: string[] = [];
  private readonly checkpoints: string[] = [];
  private readonly started = Date.now();
  private pausedAt = 0;
  private pausedTime = 0;
  private waiting?: Promise<void>;
  private release?: () => void;
  private closed = false;
  private timer?: number;

  constructor(private readonly options: ProgressOptions, private readonly owner = getZotero()?.getMainWindow()) {
    this.headline = options.title;
    active.add(this);
    try {
      const win = this.win = owner.openDialog(
        'chrome://zotseek/content/indexProgress.xhtml', '_blank',
        'chrome,centerscreen,resizable,dialog=no,width=510,height=370',
      );
      win.addEventListener('load', () => this.loaded(win), { once: true });
    } catch (error) {
      nativeLog.warn('Could not open progress window', error);
    }
  }

  private loaded(win: any): void {
    if (this.closed || win.closed) return;
    this.doc = win.document;
    win.addEventListener('unload', () => this.cancel(), { once: true });
    win.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape') this.cancel();
    });
    this.detach = attachMinimizeFollower({
      mainWindow: this.owner,
      findPopupWindow: () => win,
      setPopupVisible: (_, visible) => visible ? win.restore() : win.minimize(),
    });
    this.node('pause').addEventListener('click', () => this.isPaused() ? this.resume() : this.pause());
    this.node('cancel').addEventListener('click', () => this.cancel());
    this.node('dismiss').addEventListener('click', () => this.close());
    this.node('cancel').textContent = getString('progress-cancel');
    this.node('dismiss').textContent = getString('progress-close');
    this.render();
  }

  private node(id: string): HTMLElement { return this.doc!.getElementById(id)!; }

  private render(): void {
    if (!this.doc || this.closed || this.win.closed) return;
    const finished = this.phase === 'done' || this.phase === 'failed';
    const controls = !!this.options.cancelCallback && !finished;
    this.doc.title = this.headline;
    this.node('headline').textContent = this.headline;
    this.node('status').textContent = this.message;
    this.node('status').dataset.phase = this.phase;
    this.node('detail').textContent = this.isPaused() ? getString('progress-paused') : this.detail;
    this.node('lines').textContent = this.lines.join('\n');
    this.node('checkpoints').textContent = this.checkpoints.join('\n');
    this.node('percent').textContent = this.percent == null ? '' : this.percent + '%';
    const meter = this.node('meter');
    if (this.percent == null) meter.removeAttribute('value');
    else meter.setAttribute('value', String(this.percent));
    this.node('pause').hidden = !controls;
    this.node('pause').textContent = getString(this.isPaused() ? 'progress-resume' : 'progress-pause');
    this.node('cancel').hidden = !controls;
    this.node('dismiss').hidden = !finished;
  }

  updateProgress(text: string, percent?: number | null, extra: string[] = []): void {
    if (this.closed) return;
    this.message = text;
    this.percent = percent == null ? null : Math.max(0, Math.min(100, Math.round(percent)));
    this.detail = extra.join(' · ');
    this.render();
  }

  updateProgressWithETA(text: string, current: number, total: number): void {
    const details = [current + '/' + total];
    if (current > 0 && current < total) {
      const elapsed = (this.pausedAt || Date.now()) - this.started - this.pausedTime;
      const seconds = Math.max(0, Math.round(elapsed * (total - current) / current / 1000));
      details.push(getString('progress-eta') + ' ' + Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's');
    }
    this.updateProgress(text, total ? current / total * 100 : null, details);
  }

  setHeadline(text: string): void { this.headline = text; this.render(); }

  addLine(text: string, kind?: 'success' | 'warning'): void {
    this.lines.push((kind === 'success' ? '✓ ' : kind === 'warning' ? '⚠ ' : '') + text);
    this.render();
  }

  addCheckpointLine(text: string): void {
    this.checkpoints.push(text);
    if (this.checkpoints.length > 4) this.checkpoints.shift();
    this.render();
  }

  complete(message = this.headline, autoClose = true): void {
    this.finish('done', message, autoClose ? 15000 : 0);
  }

  error(message: string, autoClose = false): void {
    this.finish('failed', message, autoClose ? 10000 : 0);
  }

  private finish(phase: 'done' | 'failed', message: string, delay: number): void {
    if (this.closed) return;
    this.resume();
    this.phase = phase;
    this.updateProgress(message, phase === 'done' ? 100 : 0);
    if (!this.win || this.win.closed) this.close();
    else if (delay) this.timer = this.owner.setTimeout(() => this.close(), delay);
  }

  isPaused(): boolean { return this.phase === 'paused'; }
  isCancelled(): boolean { return this.phase === 'cancelled'; }

  pause(): void {
    if (this.closed || !this.options.cancelCallback || this.phase !== 'running') return;
    this.phase = 'paused';
    this.pausedAt = Date.now();
    this.waiting = new Promise(resolve => { this.release = resolve; });
    this.render();
  }

  resume(): void {
    if (!this.isPaused()) return;
    this.phase = 'running';
    this.pausedTime += Date.now() - this.pausedAt;
    this.pausedAt = 0;
    this.release?.();
    this.release = undefined;
    this.waiting = undefined;
    this.render();
  }

  async waitIfPaused(): Promise<void> {
    while (this.waiting) await this.waiting;
  }

  /**
   * Close the window and release any pause. For a cancellable operation,
   * then record the cancellation request and invoke its callback.
   * Work already in flight can finish after this method returns.
   */
  cancel(): void {
    if (this.closed) return;
    const cancellable = this.options.cancelCallback && (this.isPaused() || this.phase === 'running');
    this.close();
    if (cancellable) {
      this.phase = 'cancelled';
      this.options.cancelCallback?.();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    active.delete(this);
    this.resume();
    this.detach?.();
    if (this.timer !== undefined) this.owner.clearTimeout(this.timer);
    this.doc = undefined;
    if (this.win && !this.win.closed) this.win.close();
    this.win = null;
  }
}

/** Short notifications use only the public Zotero 11 progress API. */
export function showQuickNotification(
  message: string,
  type: 'default' | 'success' | 'fail' = 'default',
  duration = 5000,
): void {
  try {
    const Z = getZotero();
    const win = new Z.ProgressWindow({ closeOnClick: true });
    win.changeHeadline('ZotSeek');
    const row = new win.ItemProgress('document', message);
    if (type === 'fail') row.setError();
    else {
      if (type === 'success') row.setItemTypeAndIcon('document', 'tick');
      row.setProgress(100);
    }
    win.show();
    win.startCloseTimer(duration);
  } catch (error) {
    nativeLog.warn('Could not show notification', error);
  }
}
