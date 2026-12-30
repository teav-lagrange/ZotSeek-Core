import { installZoteroStub } from './helpers/zotero-stub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StableProgressWindow, closeProgressWindows, showQuickNotification } from '../src/utils/stable-progress';

function fixture(interactive = true) {
  installZoteroStub();
  const elements: Record<string, any> = {};
  const scheduled = new Map<number, () => void>();
  let cancelled = 0;
  let closed = 0;
  const win = Object.assign(new EventTarget(), {
    closed: false,
    document: {
      title: '',
      getElementById(id: string) {
        return elements[id] ??= Object.assign(new EventTarget(), {
          dataset: {}, attributes: new Map<string, string>(),
          setAttribute(k: string, value: string) { this.attributes.set(k, value); },
          removeAttribute(k: string) { this.attributes.delete(k); },
        });
      },
    },
    close() {
      closed++;
      this.closed = true;
      win.dispatchEvent(new Event('unload'));
    },
  });
  const owner = Object.assign(new EventTarget(), {
    openDialog(path: string) { assert.match(path, /indexProgress\.xhtml$/); return win; },
    setTimeout(fn: () => void, ms: number) { scheduled.set(ms, fn); return ms; },
    clearTimeout(id: number) { scheduled.delete(id); },
  });
  const progress = new StableProgressWindow({
    title: 'Indexing', cancelCallback: interactive ? () => { cancelled++; } : undefined,
  }, owner);
  return {
    progress, scheduled, win, elements, closed: () => closed, cancelled: () => cancelled,
    load: () => win.dispatchEvent(new Event('load')),
    click: (id: string) => elements[id].dispatchEvent(new Event('click')),
  };
}

test('updates before load are retained and checkpoints rotate independently of summary lines', () => {
  const { progress, load, elements } = fixture();
  progress.updateProgressWithETA('Extracting', 3, 10);
  progress.addLine('header');
  for (let i = 1; i <= 6; i++) progress.addCheckpointLine(String(i));
  load();
  assert.equal(elements.status.textContent, 'Extracting');
  assert.equal(elements.meter.attributes.get('value'), '30');
  assert.equal(elements.lines.textContent, 'header');
  assert.equal(elements.checkpoints.textContent, '3\n4\n5\n6');
  progress.updateProgress('Saving', null);
  assert.equal(elements.meter.attributes.has('value'), false);
  progress.close();
});

test('pause blocks every waiter until the resume command', async () => {
  const { progress, click, load } = fixture();
  load();
  click('pause');
  let done = false;
  const pending = Promise.all([progress.waitIfPaused(), progress.waitIfPaused()]).then(() => { done = true; });
  await Promise.resolve();
  assert.equal(done, false);
  assert.equal(progress.isPaused(), true);
  click('pause');
  await pending;
  assert.equal(progress.isPaused(), false);
  progress.close();
});

test('cancel releases a paused writer exactly once', async () => {
  const { progress, click, load, cancelled, closed } = fixture();
  load();
  click('pause');
  const pending = progress.waitIfPaused();
  click('cancel');
  progress.cancel();
  await pending;
  assert.equal(cancelled(), 1);
  assert.equal(progress.isCancelled(), true);
  assert.equal(closed(), 1);
});

test('manual window close while paused cancels the associated operation', async () => {
  const { progress, win, load, cancelled } = fixture();
  load();
  progress.pause();
  const pending = progress.waitIfPaused();
  win.close();
  await pending;
  assert.equal(cancelled(), 1);
});

test('completion before load removes controls and the timer closes only its owner', () => {
  const first = fixture(), other = fixture();
  first.progress.complete('Saved');
  first.load();
  assert.equal(first.elements.pause.hidden, true);
  assert.equal(first.elements.dismiss.hidden, false);
  first.scheduled.get(15000)!();
  assert.equal(first.closed(), 1);
  assert.equal(first.cancelled(), 0);
  assert.equal(other.closed(), 0);
  other.progress.close();
});

test('a non-interruptible clear has no pause or cancel and can dismiss errors', () => {
  const { progress, load, elements, click, scheduled } = fixture(false);
  load();
  assert.ok(elements.pause.hidden && elements.cancel.hidden);
  progress.error('failure', true);
  assert.equal(elements.status.dataset.phase, 'failed');
  click('dismiss');
  assert.equal(scheduled.size, 0);
});

test('explicit cancellation stops active work and releases completed operations', () => {
  const first = fixture(), second = fixture();
  first.progress.pause();
  second.progress.complete('complete');
  closeProgressWindows();
  assert.equal(first.cancelled(), 1);
  assert.equal(second.cancelled(), 0);
  assert.equal(second.scheduled.size, 0);
});

test('native notification uses the Zotero 11 progress row interface', () => {
  const z = installZoteroStub();
  const calls: unknown[] = [];
  z.ProgressWindow = class {
    changeHeadline() {}
    ItemProgress = class {
      setItemTypeAndIcon(_: string, icon: string) { calls.push(icon); }
      setError() { calls.push('error'); }
      setProgress(percent: number) { calls.push(percent); }
    };
    show() { calls.push('show'); }
    startCloseTimer(duration: number) { calls.push(duration); }
  };
  showQuickNotification('message', 'success', 1000);
  showQuickNotification('failure', 'fail');
  assert.deepEqual(calls, ['tick', 100, 'show', 1000, 'error', 'show', 5000]);
});

test('closing a loaded progress window for application exit never signals Cancel', () => {
  const { progress, load, cancelled, closed } = fixture();
  load();
  progress.pause();
  closeProgressWindows('shutdown');
  assert.equal(closed(), 1);
  assert.equal(progress.isPaused(), false);
  assert.equal(progress.isCancelled(), false);
  assert.equal(cancelled(), 0);
});
