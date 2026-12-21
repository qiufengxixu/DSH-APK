/**
 * archive-sync: 快照分页 / 增量补齐。
 *
 * 用一个假宿主（按 beforeSeq 返回一页事件）跑，验证的是真实协议语义：
 * `cursor` 是包含式边界、继续往前要传 `beforeSeq = cursor - 1`（protocol 3.6）。
 *
 * Run: node --test src/lib/__tests__/archive-sync.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  estimatePercent,
  fetchIncrement,
  fetchSnapshot,
  type HistoryFn,
} from '../archive-sync.ts';
import { ARCHIVE_SESSION_LIMIT, archiveImageIds } from '../archive-format.ts';

/** 一条最小事件；seq 越大越新。形状要能过档案的「只留看得见」过滤。 */
function event(seq: number) {
  const text = '第 ' + seq + ' 条';
  const assistant = seq % 2 === 0;
  return {
    type: assistant ? 'assistant/message' : 'user/message',
    seq,
    time: 1767000000000 + seq,
    data: assistant
      ? { message: { role: 'assistant', content: [{ type: 'text', text }] } }
      : { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  };
}

interface Call {
  sessionId: string;
  beforeSeq?: number;
  maxMessages?: number;
}

/**
 * 一个只有 seq 1..total 的假会话。
 *
 * 语义照插件实现：`beforeSeq` 是**包含式**边界（返回 seq <= beforeSeq），
 * `cursor` 是本页最早 seq，`hasMore` 表示还有更早的。
 */
function fakeHost(total: number, defaultMax = 10): { history: HistoryFn; calls: Call[] } {
  const calls: Call[] = [];
  const history: HistoryFn = async (sessionId, options) => {
    calls.push({ sessionId, ...options });
    const max = options.maxMessages ?? defaultMax;
    const end = options.beforeSeq === undefined ? total : Math.min(total, options.beforeSeq);
    const start = Math.max(1, end - max + 1);
    const records: { type: string; event: unknown }[] = [];
    for (let seq = start; seq <= end; seq += 1) records.push({ type: 'event', event: event(seq) });
    return { records, cursor: records.length > 0 ? start : null, hasMore: start > 1 };
  };
  return { history, calls };
}

const seqs = (events: readonly { seq?: number }[]): number[] => events.map((item) => item.seq ?? -1);

/* ---------------------------------------------------------------- 快照 */

test('fetchSnapshot walks all the way back and returns ascending seqs', async () => {
  const host = fakeHost(25);
  const progress: number[] = [];
  const result = await fetchSnapshot(host.history, 'session-1', {
    maxMessages: 10,
    maxPages: 20,
    onPage: (page) => progress.push(page.percent),
  });
  assert.equal(result.cancelled, false);
  assert.equal(result.truncated, false);
  assert.deepEqual(seqs(result.events), Array.from({ length: 25 }, (_, index) => index + 1));
  assert.equal(result.pages, 3);
  assert.equal(result.newestSeq, 25);
  assert.equal(result.oldestSeq, 1);
  // 每次翻页都往前挪，且用的是「包含式边界 - 1」。
  assert.deepEqual(host.calls.map((call) => call.beforeSeq), [undefined, 15, 5]);
  // 进度单调不减，最后一页封顶在 0.95。
  for (let index = 1; index < progress.length; index += 1) {
    assert.ok(progress[index]! >= progress[index - 1]!);
  }
  assert.ok(progress[progress.length - 1]! >= 0.9);
});

test('fetchSnapshot stops at the byte budget and keeps the newest rows', async () => {
  const host = fakeHost(400, 50);
  // 每行约 150–200 字节 -> 4 KB 的预算只装得下最后二十来条。
  const result = await fetchSnapshot(host.history, 'session-1', { maxMessages: 50, byteBudget: 4096 });
  assert.equal(result.truncated, true);
  assert.ok(result.bytes <= 4096, 'over budget: ' + result.bytes);
  assert.ok(result.items.length > 0);
  // 保留的是最新的一段：最后一条一定是 seq 400。
  assert.equal(result.events[result.events.length - 1]?.seq, 400);
  assert.ok((result.events[0]?.seq ?? 0) > 1);
});

test('fetchSnapshot reports an empty conversation instead of writing nothing', async () => {
  const host = fakeHost(0);
  const result = await fetchSnapshot(host.history, 'session-1');
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.items, []);
  assert.equal(result.truncated, false);
  assert.equal(result.cancelled, false);
});

test('an unlimited limit also lifts the page cap, so a 200-page log is not cut at 120', async () => {
  // 0.4.71：选了「无上限」以后，剩下的边界只有宿主的 hasMore（和用户自己按取消）。
  const host = fakeHost(1500, 10); // 150 页，超过默认的 SNAPSHOT_MAX_PAGES = 120
  const result = await fetchSnapshot(host.history, 'session-1', {
    maxMessages: 10,
    maxPages: Number.POSITIVE_INFINITY,
    byteBudget: Number.POSITIVE_INFINITY,
  });
  assert.equal(result.truncated, false);
  assert.equal(result.pages, 150);
  assert.equal(result.events.length, 1500);
  assert.equal(result.events[0]?.seq, 1);
});

test('without 「无上限」 the page cap still protects the host', async () => {
  const host = fakeHost(1500, 10);
  const result = await fetchSnapshot(host.history, 'session-1', { maxMessages: 10 });
  assert.equal(result.truncated, true);
  assert.equal(result.pages, 120);
});

test('fetchSnapshot honours a cancel before the first page', async () => {
  const host = fakeHost(30);
  const signal = { cancelled: true };
  const result = await fetchSnapshot(host.history, 'session-1', { signal });
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.events, []);
  // 一个请求都不该发出去。
  assert.equal(host.calls.length, 0);
});

test('fetchSnapshot cancelling mid-way returns nothing to write', async () => {
  const host = fakeHost(30);
  const signal = { cancelled: false };
  const result = await fetchSnapshot(host.history, 'session-1', {
    maxMessages: 10,
    signal,
    onPage: () => {
      // 第一页到达后用户点了「取消」。
      signal.cancelled = true;
    },
  });
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.items, []);
  assert.equal(host.calls.length, 1);
});

test('fetchSnapshot is bounded by maxPages even when the host never says hasMore=false', async () => {
  const endless: HistoryFn = async (_id, options) => {
    const end = options.beforeSeq ?? 1000;
    const start = Math.max(1, end - 9);
    const records = [];
    for (let seq = start; seq <= end; seq += 1) records.push({ type: 'event', event: event(seq) });
    return { records, cursor: start, hasMore: true };
  };
  const result = await fetchSnapshot(endless, 'session-1', { maxMessages: 10, maxPages: 3, byteBudget: ARCHIVE_SESSION_LIMIT });
  assert.equal(result.pages, 3);
  assert.equal(result.events.length, 30);
});

/* ------------------------------------------- 图片：取字节的钩子（0.4.81） */

/** 一条带附图的用户事件（手机发出去的真实形状，见 0.4.80 的会话日志）。 */
function imageEvent(seq: number, id: string) {
  return {
    type: 'user/message',
    seq,
    time: 1767000000000 + seq,
    data: {
      source: { kind: 'user' },
      content: [
        { type: 'image', attachment: { attachmentId: id, mediaType: 'image/png', bytes: 1200 } },
        { type: 'text', text: '看图 ' + seq },
      ],
    },
  };
}

test('fetchSnapshot 把图片字节内联进档案行，并计进 bytes', async () => {
  const id = 'sha256:' + 'a'.repeat(64);
  const base64 = 'iVBORw0KGgo' + 'A'.repeat(3000);
  const history: HistoryFn = async () => ({
    records: [{ type: 'event', event: imageEvent(1, id) }],
    cursor: 1,
    hasMore: false,
  });
  const asked: string[][] = [];
  const result = await fetchSnapshot(history, 'session-1', {
    images: async (events) => {
      const ids = archiveImageIds(events);
      asked.push(ids);
      return Object.fromEntries(ids.map((entry) => [entry, { data: base64, mediaType: 'image/png' }]));
    },
  });
  assert.equal(result.items.length, 1);
  assert.ok(result.items[0]!.line.includes(base64), '字节进了档案行');
  assert.ok(result.bytes > base64.length, '行字节数包含图片：' + result.bytes);
  assert.deepEqual(asked[0], [id], '翻页时把这一页的图 id 交给取图钩子');
});

test('图片比预算还大时快照不会悄悄超预算（planAppend 的账要准）', async () => {
  const id = 'sha256:' + 'b'.repeat(64);
  const base64 = 'A'.repeat(4096);
  const history: HistoryFn = async () => ({
    records: [{ type: 'event', event: imageEvent(1, id) }],
    cursor: 1,
    hasMore: false,
  });
  const result = await fetchSnapshot(history, 'session-1', {
    byteBudget: 1024,
    images: async () => ({ [id]: { data: base64 } }),
  });
  assert.equal(result.truncated, true, '放不下就标截断');
  assert.ok(result.bytes <= 1024, 'over budget: ' + result.bytes);
});

test('取图失败不能把整份快照判成失败', async () => {
  const id = 'sha256:' + 'c'.repeat(64);
  const history: HistoryFn = async () => ({
    records: [{ type: 'event', event: imageEvent(1, id) }],
    cursor: 1,
    hasMore: false,
  });
  const result = await fetchSnapshot(history, 'session-1', {
    images: async () => {
      throw new Error('网络断了');
    },
  });
  assert.equal(result.events.length, 1, '文字照样进档案');
  assert.equal(result.items.length, 1);
  const block = (JSON.parse(result.items[0]!.line) as { data: { content: Record<string, unknown>[] } }).data.content[0]!;
  assert.equal(block.data, undefined, '这张图只有引用，没有字节');
  assert.equal(block.type, 'image');
});

test('estimatePercent never promises 100% from seq numbers alone', () => {
  assert.equal(estimatePercent(1, 100), 0.95);
  assert.equal(estimatePercent(50, 100), 0.51);
  // 只翻到最新那一条：1%，不是 95%（这就是「估算」的诚实之处）。
  assert.equal(estimatePercent(100, 100), 0.01);
  assert.equal(estimatePercent(undefined, 100), 0);
  assert.equal(estimatePercent(1, 0), 0);
});

/* -------------------------------------------------------------- 增量 */

test('fetchIncrement returns only events newer than the anchor', async () => {
  const host = fakeHost(25);
  const result = await fetchIncrement(host.history, 'session-1', 20, { maxMessages: 10 });
  assert.deepEqual(seqs(result.events), [21, 22, 23, 24, 25]);
  assert.equal(result.gap, false);
  assert.equal(result.pages, 1);
});

test('fetchIncrement pages back until it overlaps the anchor', async () => {
  const host = fakeHost(25);
  const result = await fetchIncrement(host.history, 'session-1', 2, { maxMessages: 5, maxPages: 10 });
  assert.deepEqual(seqs(result.events), Array.from({ length: 23 }, (_, index) => index + 3));
  assert.equal(result.gap, false);
  assert.ok(result.pages > 1);
});

test('fetchIncrement flags a gap when the paging budget runs out', async () => {
  const host = fakeHost(60);
  const result = await fetchIncrement(host.history, 'session-1', 2, { maxMessages: 5, maxPages: 2 });
  assert.equal(result.gap, true);
  // 仍然把拿到的部分给调用方（写进去总比丢掉强），只是要提示缺口。
  assert.equal(result.events.length, 10);
  assert.deepEqual(seqs(result.events), [51, 52, 53, 54, 55, 56, 57, 58, 59, 60]);
});

test('fetchIncrement with nothing new does no work', async () => {
  const host = fakeHost(25);
  const result = await fetchIncrement(host.history, 'session-1', 25);
  assert.deepEqual(result.events, []);
  assert.equal(result.gap, false);
  assert.equal(result.pages, 1);
});

test('fetchIncrement dedupes a replay of the same seqs', async () => {
  const replay: HistoryFn = async () => ({
    records: [
      { type: 'event', event: event(5) },
      { type: 'event', event: event(6) },
      { type: 'event', event: event(6) },
      { type: 'event', event: event(7) },
    ],
    cursor: 5,
    hasMore: false,
  });
  const result = await fetchIncrement(replay, 'session-1', 5);
  assert.deepEqual(seqs(result.events), [6, 7]);
});

test('fetchIncrement cancellation returns nothing', async () => {
  const host = fakeHost(25);
  const result = await fetchIncrement(host.history, 'session-1', 2, { signal: { cancelled: true } });
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.events, []);
  assert.equal(host.calls.length, 0);
});

test('fetchIncrement 也给新出现的图取字节（增量不能只留引用）', async () => {
  const id = 'sha256:' + 'd'.repeat(64);
  const base64 = 'iVBORw0KGgo' + 'B'.repeat(400);
  const history: HistoryFn = async () => ({
    records: [{ type: 'event', event: imageEvent(8, id) }],
    cursor: 8,
    hasMore: false,
  });
  const asked: string[][] = [];
  const result = await fetchIncrement(history, 'session-1', 7, {
    images: async (events) => {
      const ids = archiveImageIds(events);
      asked.push(ids);
      return Object.fromEntries(ids.map((entry) => [entry, { data: base64, mediaType: 'image/png' }]));
    },
  });
  assert.deepEqual(seqs(result.events), [8]);
  assert.ok(result.items[0]!.line.includes(base64));
  assert.deepEqual(asked, [[id]]);
});
