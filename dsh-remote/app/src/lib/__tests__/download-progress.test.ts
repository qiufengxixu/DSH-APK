/**
 * Unit tests for the running-save state behind the progress card.
 *
 * Run: node --test src/lib/__tests__/download-progress.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  cancelActiveDownload,
  finishDownload,
  getActiveDownload,
  measureSpeed,
  setDownloadStage,
  startDownload,
  subscribeDownload,
  updateDownloadProgress,
} from '../download-progress.ts';

test('the card is visible while a save runs and hides when it finishes', () => {
  assert.equal(getActiveDownload(), null, 'nothing is saving at first');
  let events = 0;
  const unsubscribe = subscribeDownload(() => {
    events += 1;
  });

  const id = startDownload({ name: 'a.apk', path: 'work/a.apk', onCancel: () => undefined });
  assert.equal(events, 1, 'subscribers hear about the new save');
  assert.deepEqual(getActiveDownload(), { id, name: 'a.apk', fraction: 0, path: 'work/a.apk' });

  updateDownloadProgress(id, 0.5);
  assert.equal(getActiveDownload()?.fraction, 0.5);
  assert.equal(events, 2);

  finishDownload(id);
  assert.equal(getActiveDownload(), null, 'the card hides on finish');
  finishDownload(id);
  assert.equal(getActiveDownload(), null, 'finishing twice is harmless');

  unsubscribe();
  startDownload({ name: 'b.apk' });
  assert.equal(events, 3, 'unsubscribed listeners stop hearing');
  finishDownload(getActiveDownload()?.id ?? -1);
});

test('fractions are clamped and NaN never moves the bar', () => {
  const id = startDownload({ name: 'a.apk' });
  updateDownloadProgress(id, 1.4);
  assert.equal(getActiveDownload()?.fraction, 1);
  // Backwards values are ignored: a bar that resets reads as a second download.
  updateDownloadProgress(id, -0.3);
  assert.equal(getActiveDownload()?.fraction, 1);
  updateDownloadProgress(id, Number.NaN);
  assert.equal(getActiveDownload()?.fraction, 1);
  finishDownload(id);
});

test('the bar never goes backwards inside one save', () => {
  const id = startDownload({ name: 'a.apk' });
  updateDownloadProgress(id, 0.4);
  updateDownloadProgress(id, 0.9);
  // The folder copy used to restart this at 0 and climb again.
  updateDownloadProgress(id, 0.05);
  assert.equal(getActiveDownload()?.fraction, 0.9, 'a reset is ignored');
  updateDownloadProgress(id, 0.95);
  assert.equal(getActiveDownload()?.fraction, 0.95, 'forward again once it catches up');
  // A new save still starts from zero, which is what startDownload is for.
  const next = startDownload({ name: 'b.apk' });
  assert.equal(getActiveDownload()?.fraction, 0);
  finishDownload(next);
  finishDownload(id);
});

test('the write stage is recorded once and cleared by the next save', () => {
  const id = startDownload({ name: 'a.apk' });
  assert.equal(getActiveDownload()?.stage, undefined);
  setDownloadStage(id, 'write');
  assert.equal(getActiveDownload()?.stage, 'write');
  let events = 0;
  const unsubscribe = subscribeDownload(() => {
    events += 1;
  });
  setDownloadStage(id, 'write');
  assert.equal(events, 0, 'the same stage twice does not redraw the card');
  unsubscribe();
  finishDownload(id);
  const next = startDownload({ name: 'b.apk' });
  assert.equal(getActiveDownload()?.stage, undefined);
  finishDownload(next);
});

test('a newer save wins and stale calls are ignored', () => {
  const first = startDownload({ name: 'first.apk' });
  const second = startDownload({ name: 'second.apk' });
  assert.equal(getActiveDownload()?.name, 'second.apk');

  updateDownloadProgress(first, 0.9);
  assert.equal(getActiveDownload()?.fraction, 0, 'a stale progress update is dropped');
  finishDownload(first);
  assert.equal(getActiveDownload()?.name, 'second.apk', 'a stale finish is dropped');

  finishDownload(second);
  assert.equal(getActiveDownload(), null);
});

test('cancelling runs the registered abort and stops after finishing', () => {
  let cancelled = 0;
  const id = startDownload({ name: 'a.apk', onCancel: () => { cancelled += 1; } });
  cancelActiveDownload();
  assert.equal(cancelled, 1);
  finishDownload(id);
  cancelActiveDownload();
  assert.equal(cancelled, 1, 'nothing is registered after the finish');
  assert.equal(getActiveDownload(), null);
});

test('cancelling without a handler or a save does nothing', () => {
  cancelActiveDownload();
  const id = startDownload({ name: 'a.apk' });
  cancelActiveDownload();
  finishDownload(id);
});

test('measureSpeed is live in the first second and averaged after it', () => {
  assert.equal(measureSpeed([]), undefined);
  assert.equal(measureSpeed([{ at: 0, bytes: 100 }]), undefined);
  // 60 ms is still too short to tell anything.
  assert.equal(measureSpeed([{ at: 0, bytes: 0 }, { at: 60, bytes: 10_000 }]), undefined);

  // Inside the first second the newest pair is reported as-is: 10 kB in 100 ms.
  assert.equal(measureSpeed([{ at: 0, bytes: 0 }, { at: 100, bytes: 10_000 }]), 100_000);

  // Once a full window is buffered, the whole window is averaged.
  assert.equal(measureSpeed([{ at: 0, bytes: 0 }, { at: 1000, bytes: 1_048_576 }]), 1_048_576);
  assert.equal(
    measureSpeed([{ at: 0, bytes: 0 }, { at: 600, bytes: 900_000 }, { at: 1000, bytes: 1_000_000 }]),
    1_000_000,
    'the last pair alone would read 250 kB/s; the window reports the true average',
  );
  // A shrinking counter never reports a rate.
  assert.equal(measureSpeed([{ at: 0, bytes: 5_000 }, { at: 800, bytes: 1_000 }]), undefined);
});

test('the progress card learns a transfer rate from byte counters', () => {
  const id = startDownload({ name: 'a.apk' });
  assert.equal(getActiveDownload()?.bytesPerSecond, undefined, 'no rate before the first readings');

  updateDownloadProgress(id, 0, { written: 0, total: 4_000_000 }, 1_000);
  assert.equal(getActiveDownload()?.bytesPerSecond, undefined, 'one reading cannot measure');

  updateDownloadProgress(id, 0.25, { written: 1_000_000, total: 4_000_000 }, 2_000);
  const rate = getActiveDownload()?.bytesPerSecond ?? 0;
  assert.ok(Math.abs(rate - 1_000_000) < 1_000, 'about 1 MB/s, got ' + rate);
  assert.equal(getActiveDownload()?.fraction, 0.25);

  // The next save starts without the previous rate.
  const next = startDownload({ name: 'b.apk' });
  assert.equal(getActiveDownload()?.bytesPerSecond, undefined);
  finishDownload(next);
});

test('a save without byte counters still moves the bar', () => {
  const id = startDownload({ name: 'a.apk' });
  updateDownloadProgress(id, 0.4);
  assert.equal(getActiveDownload()?.fraction, 0.4);
  assert.equal(getActiveDownload()?.bytesPerSecond, undefined);
  finishDownload(id);
});