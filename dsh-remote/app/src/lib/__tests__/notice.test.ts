/**
 * 电脑端的报错 → 手机端的一行提示（0.4.66）。
 *
 * 样例来自真实会话日志（`~/.dsh/sessions` 里那些 `session.v4.jsonl.zstd` 解出来的
 * `llm/retry` 与 `turn/end` 事件），字段名照抄。
 *
 * Run: node --test src/lib/__tests__/notice.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { failureParts, failureReason, humanizeFailure, recoveryLabel, recoverySeconds, retryNotice, turnEndNotice } from '../notice.ts';

const RATE_LIMIT = {
  message:
    '429: {"message":"upstream rate limit reached for this model; retry in 36040s - {\\"code\\":6004,\\"msg\\":\\"您的使用量已超出频率限制，将在 2026-11-25 00:10:19 UTC+8 重置，您也可以切换其他模型继续使用。\\"}","type":"rate_limit_error","code":429,"retry_after":36040}',
  code: 'RATE_LIMIT',
};

test('an HTTP prefix and the outer JSON are peeled off', () => {
  assert.equal(
    humanizeFailure(RATE_LIMIT.message),
    '您的使用量已超出频率限制，将在 2026-11-25 00:10:19 UTC+8 重置，您也可以切换其他模型继续使用。',
  );
});

test('a plain message is left alone', () => {
  assert.equal(humanizeFailure('connection reset by peer'), 'connection reset by peer');
  assert.equal(humanizeFailure(''), '');
  assert.equal(humanizeFailure(undefined), '');
});

test('a broken JSON tail falls back to readable text instead of throwing', () => {
  const text = humanizeFailure('500: {"message":"boom",');
  assert.ok(text.length > 0);
  assert.ok(!text.startsWith('500:'), '状态码前缀要先去掉');
});

test('very long details are cut with an ellipsis', () => {
  const text = humanizeFailure('x'.repeat(600));
  assert.equal(text.length, 240);
  assert.ok(text.endsWith('…'));
});

test('failureParts keeps the DSH code next to the text', () => {
  assert.deepEqual(failureParts(RATE_LIMIT), {
    detail: '您的使用量已超出频率限制，将在 2026-11-25 00:10:19 UTC+8 重置，您也可以切换其他模型继续使用。',
    code: 'RATE_LIMIT',
  });
});

test('a retry attempt reads as 「第 2/5 次」 and reuses one row per retryId', () => {
  const first = retryNotice(
    { retryId: 'r1', retry: 1, maxRetries: 5, failure: RATE_LIMIT },
    1000,
  );
  const third = retryNotice(
    { retryId: 'r1', retry: 3, maxRetries: 5, failure: RATE_LIMIT },
    3000,
  );
  assert.equal(first?.title, '模型报错，正在重试（1/5）');
  assert.equal(third?.title, '模型报错，正在重试（3/5）');
  assert.equal(first?.id, third?.id, '同一个 retryId 必须落到同一行');
  assert.equal(third?.tone, 'warn');
  assert.equal(third?.code, 'RATE_LIMIT');
});

test('a retry without maxRetries still reads; junk yields no notice', () => {
  const notice = retryNotice({ retryId: 'r2', retry: 2, failure: { message: 'timeout', code: 'TIMEOUT' } }, 5);
  assert.equal(notice?.title, '模型报错，正在重试（2）');
  assert.equal(retryNotice(undefined, 5), null);
  assert.equal(retryNotice({ retry: 1 }, 5), null);
});

test('a failed turn shows the reason; a normal ending shows nothing', () => {
  const failed = turnEndNotice(
    { turn: 10, reason: { kind: 'error', error: RATE_LIMIT } },
    9000,
    'turn-notice-1',
  );
  assert.equal(failed?.title, '这一轮失败');
  assert.equal(failed?.tone, 'error');
  assert.equal(failed?.code, 'RATE_LIMIT');
  assert.ok((failed?.detail ?? '').includes('您的使用量已超出频率限制'));
  assert.equal(turnEndNotice({ turn: 1, reason: { kind: 'completed' } }, 1, 'x'), null);
  assert.equal(turnEndNotice({ turn: 2, reason: { kind: 'forked' } }, 1, 'x'), null);
});

test('a user stop is not an error; blocked and interrupted are explained', () => {
  assert.equal(turnEndNotice({ reason: { kind: 'aborted', reason: { kind: 'user' } } }, 1, 'x'), null);
  assert.equal(turnEndNotice({ reason: { kind: 'blocked' } }, 1, 'x')?.tone, 'warn');
  assert.equal(turnEndNotice({ reason: { kind: 'interrupted' } }, 1, 'x')?.tone, 'info');
  assert.equal(turnEndNotice({}, 1, 'x'), null);
});

/* ------------------------------------------------------- 原因归类（0.4.68） */

const NOW = new Date(2026, 10, 24, 23, 0, 0).getTime();

test('a rate limit is named, and the recovery clock comes from retry_after', () => {
  const reason = failureReason(RATE_LIMIT, NOW);
  assert.equal(reason.label, '限流');
  assert.equal(reason.recovery, '约 10 小时后恢复');
});

test('the Chinese 「将在 … 重置」 wording is understood too', () => {
  const text = '429: every usable account in realm cn is cooling the upstream window';
  const withClock = text + '；将在 2026-11-25 09:00:00 UTC+8 重置';
  assert.equal(recoverySeconds(withClock, NOW), 10 * 3600);
  assert.equal(recoveryLabel(10 * 3600), '约 10 小时后恢复');
  assert.equal(recoveryLabel(1500), '约 25 分钟后恢复');
  assert.equal(recoveryLabel(40), '约 40 秒后恢复');
  assert.equal(recoveryLabel(undefined), '');
});

test('other failures get a reason without inventing a recovery time', () => {
  assert.equal(failureReason({ code: 'TIMEOUT', message: 'request timed out' }, NOW).label, '请求超时');
  assert.equal(failureReason({ code: 'TRANSPORT', message: 'socket hang up' }, NOW).label, '网络不通');
  assert.equal(failureReason({ code: 'SERVER', message: '503 Service Unavailable' }, NOW).label, '服务端故障');
  assert.equal(failureReason({ code: 'EMPTY_RESPONSE', message: '' }, NOW).label, '返回了空内容');
  assert.equal(failureReason({ message: '401: invalid api key' }, NOW).label, 'Key 无效或没有权限');
  assert.equal(failureReason({ message: '402: insufficient quota' }, NOW).label, '余额不足');
  assert.equal(failureReason({ message: 'model_not_found: that model is gone' }, NOW).label, '模型不存在');
  assert.equal(failureReason({ message: 'maximum context length exceeded' }, NOW).label, '上下文超长');
  assert.equal(failureReason({ message: 'content filter blocked this' }, NOW).label, '被内容策略拦下');
  assert.equal(failureReason({ message: 'something odd happened' }, NOW).label, '未识别的错误');
  assert.equal(failureReason(undefined, NOW).label, '未识别的错误');
});

test('a final failure writes the reason and the recovery clock', () => {
  const notice = turnEndNotice(
    { turn: 10, reason: { kind: 'error', error: RATE_LIMIT } },
    1795500531425,
    'turn-notice-1',
  );
  assert.equal(notice?.title, '这一轮失败');
  assert.ok((notice?.reason ?? '').startsWith('限流'));
  assert.ok((notice?.reason ?? '').includes('后恢复'));
});

test('a retry row says exactly the same cause as the final failure', () => {
  const notice = retryNotice({ retryId: 'r9', retry: 2, maxRetries: 5, failure: RATE_LIMIT }, 1795500515239);
  assert.equal(notice?.title, '模型报错，正在重试（2/5）');
  assert.equal(notice?.reason, '限流，约 10 小时后恢复');
});
