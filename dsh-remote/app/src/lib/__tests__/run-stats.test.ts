/**
 * Unit tests for the chat status strip (lib/run-stats.ts).
 *
 * Run: node --test src/lib/__tests__/run-stats.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { deriveRunStats, formatRunStats } from '../run-stats.ts';
import type { TranscriptItem, TranscriptTodoStatus } from '../transcript.ts';

const assistant = (
  usage: Record<string, number> | undefined,
  timing: { startedAt?: number; endedAt?: number; time?: number } = {},
  id = 'a1',
): TranscriptItem => ({
  kind: 'assistant',
  id,
  text: 'done',
  usage,
  ...(timing.startedAt === undefined ? {} : { startedAt: timing.startedAt }),
  ...(timing.endedAt === undefined ? {} : { endedAt: timing.endedAt }),
  time: timing.time ?? 9000,
});

const todo = (statuses: TranscriptTodoStatus[], id = 'todo-1'): TranscriptItem => ({
  kind: 'todo',
  id,
  items: statuses.map((status, index) => ({ id: status + index, title: 'task ' + index, status })),
  time: 1,
});

test('no data yields no stats and an empty line', () => {
  assert.deepEqual(deriveRunStats([]), {});
  assert.deepEqual(deriveRunStats(undefined), {});
  assert.deepEqual(deriveRunStats(null), {});
  assert.equal(formatRunStats({}), '');
  assert.equal(formatRunStats(deriveRunStats([{ kind: 'assistant', id: 'a', text: 'hi', time: 1 }])), '');
});

test('usage without timing omits tok/s instead of inventing one', () => {
  const stats = deriveRunStats([
    assistant({ inputTokens: 9314, outputTokens: 25, totalTokens: 12546 }, { time: 9000 }),
  ]);
  assert.equal(stats.tokensPerSecond, undefined);
  assert.equal(stats.stepTokens, 25);
  assert.equal(stats.totalTokens, 12546);
  assert.equal(formatRunStats(stats), '本轮 25 tok · 累计 12.5K tok');
});

test('step duration produces the generation speed', () => {
  const stats = deriveRunStats([
    assistant({ inputTokens: 9314, outputTokens: 25, totalTokens: 12546 }, { startedAt: 1000, endedAt: 9000 }),
  ]);
  assert.equal(stats.tokensPerSecond, 3.125);
  assert.equal(formatRunStats(stats), '3.1 tok/s · 本轮 25 tok · 累计 12.5K tok');
});

test('the step end falls back to the message arrival time', () => {
  const stats = deriveRunStats([
    assistant({ outputTokens: 120, totalTokens: 400 }, { startedAt: 1000, time: 6000 }),
  ]);
  assert.equal(stats.tokensPerSecond, 24);
  assert.equal(formatRunStats(stats), '24 tok/s · 本轮 120 tok · 累计 400 tok');
});

test('very short or backwards steps do not produce a rate', () => {
  assert.equal(deriveRunStats([assistant({ outputTokens: 10 }, { startedAt: 5000, endedAt: 5050 })]).tokensPerSecond, undefined);
  assert.equal(deriveRunStats([assistant({ outputTokens: 10 }, { startedAt: 5000, endedAt: 4000 })]).tokensPerSecond, undefined);
  assert.equal(deriveRunStats([assistant({ outputTokens: 0 }, { startedAt: 1000, endedAt: 9000 })]).tokensPerSecond, undefined);
});

test('cache hit rate is computed, rounded and clamped', () => {
  const stats = deriveRunStats([
    assistant({ inputTokens: 2, cacheReadTokens: 998, outputTokens: 100, totalTokens: 1100 }, { startedAt: 1000, endedAt: 9000 }),
  ]);
  assert.equal(stats.cacheHitRate, 99.8);
  assert.equal(formatRunStats(stats), '12.5 tok/s · 缓存 99.8% · 本轮 100 tok · 累计 1.1K tok');

  const full = deriveRunStats([assistant({ inputTokens: 0, cacheReadTokens: 5000, outputTokens: 1 })]);
  assert.equal(full.cacheHitRate, 100);
  assert.equal(formatRunStats(full), '缓存 100% · 本轮 1 tok · 累计 1 tok');

  const third = deriveRunStats([assistant({ inputTokens: 200, cacheReadTokens: 100, outputTokens: 1 })]);
  assert.equal(third.cacheHitRate, 33.3);
});

test('cache is skipped when the host does not report it', () => {
  const stats = deriveRunStats([assistant({ inputTokens: 100, outputTokens: 10, totalTokens: 110 })]);
  assert.equal(stats.cacheHitRate, undefined);
  assert.equal(formatRunStats(stats), '本轮 10 tok · 累计 110 tok');
});

test('total falls back to input + output', () => {
  const stats = deriveRunStats([assistant({ inputTokens: 100, outputTokens: 50 })]);
  assert.equal(stats.totalTokens, 150);
  assert.equal(formatRunStats(stats), '本轮 50 tok · 累计 150 tok');
});

test('the last completed step wins and a streaming fragment is ignored', () => {
  const items: TranscriptItem[] = [
    assistant({ outputTokens: 10, totalTokens: 200 }, { startedAt: 1000, endedAt: 3000 }, 'a1'),
    { kind: 'assistant', id: 'streaming-1', text: 'typing', time: 4000, streaming: true },
    assistant({ outputTokens: 50, totalTokens: 900 }, { startedAt: 5000, endedAt: 6000 }, 'a2'),
  ];
  const stats = deriveRunStats(items);
  assert.equal(stats.stepTokens, 50);
  assert.equal(stats.totalTokens, 900);
  assert.equal(stats.tokensPerSecond, 50);
});

test('K and M abbreviations match the usage formatter', () => {
  assert.equal(formatRunStats({ totalTokens: 754_500 }), '累计 754.5K tok');
  assert.equal(formatRunStats({ totalTokens: 1_200_000 }), '累计 1.2M tok');
  assert.equal(formatRunStats({ totalTokens: 999 }), '累计 999 tok');
});

test('the newest todo list reports done over total', () => {
  const items: TranscriptItem[] = [
    todo(['completed', 'pending', 'completed', 'in-progress'], 'todo-old'),
    todo(['completed', 'in-progress', 'pending'], 'todo-new'),
  ];
  const stats = deriveRunStats(items);
  assert.equal(stats.todoDone, 1);
  assert.equal(stats.todoTotal, 3);
  assert.equal(formatRunStats(stats), '任务 1/3');
});

test('cancelled tasks count as not done but still in the total', () => {
  const stats = deriveRunStats([todo(['completed', 'cancelled'])]);
  assert.equal(stats.todoDone, 1);
  assert.equal(stats.todoTotal, 2);
  assert.equal(formatRunStats(stats), '任务 1/2');
});

test('everything together keeps the desktop order', () => {
  const items: TranscriptItem[] = [
    todo(['completed', 'completed', 'pending'], 'todo-1'),
    assistant(
      { inputTokens: 2, cacheReadTokens: 998, outputTokens: 105, totalTokens: 754_500 },
      { startedAt: 1_000, endedAt: 9_000 },
    ),
  ];
  assert.equal(
    formatRunStats(deriveRunStats(items)),
    '13.1 tok/s · 缓存 99.8% · 本轮 105 tok · 累计 754.5K tok · 任务 2/3',
  );
});
