import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatRunStats } from '../run-stats.ts';
import {
  billedInputTokens,
  cacheHitPercent,
  contextOccupancy,
  deriveSessionUsage,
  formatContextPercent,
  formatSessionTotal,
  readContextUsage,
  readTokenUsage,
  sessionUsageRows,
  totalTokens,
} from '../session-usage.ts';
import type { TranscriptItem } from '../transcript.ts';

const assistant = (seq: number, usage: Record<string, number>): TranscriptItem => ({
  kind: 'assistant',
  id: 'a' + seq,
  seq,
  usage,
  text: 'ok',
  time: seq * 1000,
});

test('readTokenUsage accepts the projection and rejects empty payloads', () => {
  assert.deepEqual(
    readTokenUsage({ uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 0 }),
    { uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 0 },
  );
  assert.equal(readTokenUsage({ uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }), undefined);
  assert.equal(readTokenUsage({ uncachedInputTokens: 'x' }), undefined);
  assert.equal(readTokenUsage(null), undefined);
});

test('readContextUsage keeps whatever half of the pair the host sent', () => {
  assert.deepEqual(readContextUsage({ pressureTokens: 234002, projectedTokens: 240000, contextWindow: 1000000 }), {
    pressureTokens: 234002,
    projectedTokens: 240000,
    contextWindow: 1000000,
  });
  assert.deepEqual(readContextUsage({ contextWindow: 1000000 }), { contextWindow: 1000000 });
  assert.equal(readContextUsage({}), undefined);
});

test('context occupancy uses projectedTokens over pressureTokens like the desktop meter', () => {
  assert.deepEqual(contextOccupancy({ pressureTokens: 641285, projectedTokens: 643456, contextWindow: 1000000 }), {
    percent: 64,
    usedTokens: 643456,
    contextWindow: 1000000,
  });
  assert.equal(formatContextPercent({ pressureTokens: 641285, projectedTokens: 643456, contextWindow: 1000000 }), '64%');
  assert.equal(formatContextPercent({ pressureTokens: 400000, contextWindow: 1000000 }), '40%');
  // A full or over-full window never prints above 100%; 0 is an honest reading.
  assert.equal(formatContextPercent({ projectedTokens: 1200000, contextWindow: 1000000 }), '100%');
  assert.equal(formatContextPercent({ projectedTokens: 0, contextWindow: 1000000 }), '0%');
  // Both a numerator and capacity are required; never invent a percentage.
  assert.equal(contextOccupancy({ pressureTokens: 1000 }), undefined);
  assert.equal(contextOccupancy({ contextWindow: 1000000 }), undefined);
  assert.equal(contextOccupancy(undefined), undefined);
});

test('the snapshot baseline already covers messages at or before asOfSeq', () => {
  const base = { asOfSeq: 10, totals: { uncachedInputTokens: 1000, outputTokens: 100, cacheReadTokens: 5000, cacheWriteTokens: 0 } };
  const items = [
    assistant(8, { inputTokens: 999999, outputTokens: 999999 }), // inside the baseline
    assistant(12, { inputTokens: 40, outputTokens: 7 }),
    { kind: 'tool', id: 't', callId: 'c', name: 'pwsh', status: 'ok', time: 0 } as TranscriptItem,
  ];
  assert.deepEqual(deriveSessionUsage(base, items), {
    uncachedInputTokens: 1040,
    outputTokens: 107,
    cacheReadTokens: 5000,
    cacheWriteTokens: 0,
  });
});

test('without a baseline the loaded transcript is summed as a lower bound', () => {
  const usage = deriveSessionUsage(undefined, [
    assistant(1, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 }),
    assistant(2, { inputTokens: 20, outputTokens: 6, cacheReadTokens: 0 }),
    assistant(3, {}), // no usage recorded
  ]);
  assert.deepEqual(usage, { uncachedInputTokens: 30, outputTokens: 11, cacheReadTokens: 2, cacheWriteTokens: 0 });
});

test('a baseline without asOfSeq is shown alone rather than double counted', () => {
  const totals = { uncachedInputTokens: 5, outputTokens: 1, cacheReadTokens: 9, cacheWriteTokens: 0 };
  assert.deepEqual(deriveSessionUsage({ totals }, [assistant(20, { inputTokens: 100 })]), totals);
  assert.equal(deriveSessionUsage(undefined, []), undefined);
});

test('whole-session totals and the cache share match the desktop formula', () => {
  const usage = {
    uncachedInputTokens: 5_335_043,
    outputTokens: 931_945,
    cacheReadTokens: 483_774_208,
    cacheWriteTokens: 0,
  };
  assert.equal(billedInputTokens(usage), 489_109_251);
  assert.equal(totalTokens(usage), 490_041_196);
  assert.equal(cacheHitPercent(usage), 98.9);
  assert.equal(formatSessionTotal(usage), '490M tok');
  assert.equal(formatSessionTotal(undefined), undefined);
});

test('the breakdown names every bucket and adds the context window', () => {
  const rows = sessionUsageRows(
    { uncachedInputTokens: 5_335_043, outputTokens: 931_945, cacheReadTokens: 483_774_208, cacheWriteTokens: 0 },
    { pressureTokens: 234_002, contextWindow: 1_000_000 },
  );
  assert.deepEqual(rows, [
    { label: '输入（未缓存）', value: '5.3M' },
    { label: '缓存读', value: '483.8M' },
    { label: '输出', value: '931.9K' },
    { label: '合计', value: '490M' },
    { label: '缓存命中', value: '98.9%' },
    { label: '上下文占用', value: '234K / 1M（23%）' },
  ]);
});

test('the strip shows the session total instead of the per-step one', () => {
  const stats = { tokensPerSecond: 12.3, cacheHitRate: 99.2, stepTokens: 921, totalTokens: 754_500 };
  assert.deepEqual(
    formatRunStats(stats, '490M tok').split(' · '),
    ['12.3 tok/s', '缓存 99.2%', '本轮 921 tok', '会话 490M tok'],
  );
  assert.deepEqual(
    formatRunStats(stats).split(' · '),
    ['12.3 tok/s', '缓存 99.2%', '本轮 921 tok', '累计 754.5K tok'],
  );
  assert.equal(formatRunStats({}, '490M tok'), '会话 490M tok');
});
