/**
 * Unit tests for the network deadline helper (lib/deadline.ts).
 *
 * Run: node --test src/lib/__tests__/deadline.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DeadlineError, withDeadline } from '../deadline.ts';

test('a slow promise is cut off with DeadlineError', async () => {
  const started = Date.now();
  await assert.rejects(
    withDeadline(new Promise(() => undefined), 40, '连接超时'),
    (error) => error instanceof DeadlineError && error.message === '连接超时',
  );
  assert.ok(Date.now() - started < 1000);
});

test('a promise that answers in time passes its value through', async () => {
  assert.equal(await withDeadline(Promise.resolve('ok'), 500), 'ok');
  const later = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 10));
  assert.equal(await withDeadline(later, 500), 'late');
});

test('a rejection is forwarded unchanged, not turned into a deadline', async () => {
  const boom = new Error('boom');
  await assert.rejects(withDeadline(Promise.reject(boom), 500), (error) => error === boom);
});

test('the timer does not keep the process busy after a fast answer', async () => {
  // If the timer were left armed the runner would stay alive for 30 s.
  const started = Date.now();
  await withDeadline(Promise.resolve(1), 30_000);
  assert.ok(Date.now() - started < 1000);
});
