/**
 * Unit tests for the resumable-download decision.
 *
 * A relayed link drops long transfers; the app keeps the bytes it has and asks
 * for the tail with `Range: bytes=N-`. What the answer means is decided here, so
 * the streaming code in downloads.ts only applies a plan.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AUTO_RESUME_LIMIT, resumePlan, shouldAutoResume, sizeVerdict } from '../download-resume.ts';
test('a fresh download with no bytes on disk starts at zero', () => {
  assert.deepEqual(resumePlan({ have: 0, status: 200, contentLength: '1000' }), {
    truncate: false,
    start: 0,
    total: 1000,
    complete: false,
  });
});

test('a 206 continues from the bytes already saved', () => {
  assert.deepEqual(resumePlan({ have: 400, status: 206, contentRange: 'bytes 400-999/1000' }), {
    truncate: false,
    start: 400,
    total: 1000,
    complete: false,
  });
  // An open-ended answer without a total still resumes; the bar just stays put.
  assert.deepEqual(resumePlan({ have: 400, status: 206, contentRange: null, contentLength: '600' }), {
    truncate: false,
    start: 400,
    complete: false,
  });
  // A different start offset would append the tail at the wrong place.
  assert.deepEqual(resumePlan({ have: 400, status: 206, contentRange: 'bytes 0-999/1000' }), {
    truncate: false,
    start: 400,
    total: 1000,
    complete: false,
    restart: true,
  });
});

test('a 200 answer to a ranged request restarts from zero', () => {
  // The host ignored the range: keeping the partial would corrupt the file.
  assert.deepEqual(resumePlan({ have: 400, status: 200, contentLength: '1000' }), {
    truncate: true,
    start: 0,
    total: 1000,
    complete: false,
  });
});

test('416 only means complete when the partial size matches the total', () => {
  assert.deepEqual(resumePlan({ have: 1000, status: 416, contentRange: 'bytes */1000' }), {
    truncate: false,
    start: 1000,
    total: 1000,
    complete: true,
  });
  // Nothing on disk, a partial longer than the file, or no total at all cannot
  // prove completion: restart instead of marking a broken file as saved.
  assert.deepEqual(resumePlan({ have: 0, status: 416 }), {
    truncate: false,
    start: 0,
    complete: false,
    restart: true,
  });
  assert.deepEqual(resumePlan({ have: 1200, status: 416, contentRange: 'bytes */1000' }), {
    truncate: false,
    start: 1200,
    total: 1000,
    complete: false,
    restart: true,
  });
});

test('a missing or junk size never yields NaN progress', () => {
  assert.deepEqual(resumePlan({ have: 0, status: 200, contentLength: null }), {
    truncate: false,
    start: 0,
    complete: false,
  });
  assert.deepEqual(resumePlan({ have: 0, status: 200, contentLength: 'garbage' }), {
    truncate: false,
    start: 0,
    complete: false,
  });
  assert.deepEqual(resumePlan({ have: -5, status: 206, contentRange: 'bytes 0-9/10' }), {
    truncate: false,
    start: 0,
    total: 10,
    complete: false,
  });
  assert.equal(resumePlan({ have: 1, status: 206, contentRange: 'bytes 1-9/*' }).total, undefined);
});

test('sizeVerdict catches short and oversized transfers when the total is known', () => {
  assert.equal(sizeVerdict(1000, 1000), 'ok');
  assert.equal(sizeVerdict(999, 1000), 'short');
  assert.equal(sizeVerdict(1001, 1000), 'long');
  // No total (or a junk total) cannot prove anything; never call that complete.
  assert.equal(sizeVerdict(999, undefined), 'unknown');
  assert.equal(sizeVerdict(999, 0), 'unknown');
  assert.equal(sizeVerdict(999, Number.NaN), 'unknown');
  assert.equal(sizeVerdict(Number.NaN, 1000), 'unknown');
});

/* ---------------------------- 切后台被打断：要不要回前台自动接着下（0.4.90） */

test('切后台后的网络失败自动续，用户取消 / 没切后台 / 超次数都不续', () => {
  // 典型：切后台 → 系统掐掉 socket → network 失败 → 回前台自动从断点续
  assert.equal(shouldAutoResume({ code: 'network', wentBackground: true, attempts: 0 }), true);
  assert.equal(shouldAutoResume({ code: 'network', wentBackground: true, attempts: AUTO_RESUME_LIMIT - 1 }), true);
  // 已经自动续够次数：别再偷偷重试，照常报错
  assert.equal(shouldAutoResume({ code: 'network', wentBackground: true, attempts: AUTO_RESUME_LIMIT }), false);
  // 用户自己点的「取消」不是失败，不能续
  assert.equal(shouldAutoResume({ code: 'cancelled', wentBackground: true, attempts: 0, cancelledByUser: true }), false);
  // 一直没切过后台：那是真的下载失败，直接报出来
  assert.equal(shouldAutoResume({ code: 'network', wentBackground: false, attempts: 0 }), false);
  // 写盘失败（磁盘满、权限）续也没用
  assert.equal(shouldAutoResume({ code: 'write', wentBackground: true, attempts: 0 }), false);
  // 不是 DownloadError 的异常：只在「切过后台」的情况下才当网络问题续
  assert.equal(shouldAutoResume({ code: undefined, wentBackground: true, attempts: 0 }), true);
  assert.equal(shouldAutoResume({ code: undefined, wentBackground: false, attempts: 0 }), false);
});
