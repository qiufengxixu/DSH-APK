/**
 * Unit tests for the queued-message helpers (lib/queue.ts).
 *
 * Run: node --test src/lib/__tests__/queue.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  QUEUE_COLLAPSED_ROWS,
  QUEUE_STEERED_LABEL,
  QUEUE_TEXT_MAX,
  dropQueueItem,
  queueExpandLabel,
  queueHeaderLabel,
  queueItemLabel,
  queueItemSteered,
  readQueueItems,
  visibleQueueItems,
} from '../queue.ts';
import type { QueueItem } from '../types.ts';

const item = (patch: Partial<QueueItem> = {}): QueueItem => ({
  itemId: 'q1',
  target: 'next-turn',
  text: '检查一下构建',
  images: 0,
  time: null,
  ...patch,
});

test('readQueueItems ignores payloads that are not a queue array', () => {
  for (const value of [undefined, null, {}, 'queue', 42, true]) {
    assert.deepEqual(readQueueItems(value), [], String(value));
  }
  assert.deepEqual(readQueueItems([]), []);
});

test('readQueueItems keeps a well-formed item untouched', () => {
  const payload = [
    { itemId: 'a', target: 'next-step', text: 'hi', images: 2, time: 1_700_000_000_000 },
  ];
  assert.deepEqual(readQueueItems(payload), [
    { itemId: 'a', target: 'next-step', text: 'hi', images: 2, time: 1_700_000_000_000 },
  ]);
});

test('readQueueItems normalizes the optional fields', () => {
  const [first] = readQueueItems([{ itemId: 'a', target: 'next-step', text: 'x' }]);
  assert.equal(first?.target, 'next-step');
  assert.equal(first?.images, 0);
  assert.equal(first?.time, null);

  // An unknown or missing target is the safe default: wait for the next turn.
  for (const target of [undefined, 'later', null, 1]) {
    assert.equal(readQueueItems([{ itemId: 'b', text: 'x', target }])[0]?.target, 'next-turn');
  }
});

test('readQueueItems counts images as whole positive numbers only', () => {
  assert.equal(readQueueItems([{ itemId: 'a', text: 'x', images: 2.8 }])[0]?.images, 2);
  assert.equal(readQueueItems([{ itemId: 'b', text: 'x', images: 3 }])[0]?.images, 3);
  for (const images of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, '3', null, true]) {
    assert.equal(readQueueItems([{ itemId: 'c', text: 'x', images }])[0]?.images, 0, String(images));
  }
  // An image count alone is content: the row still renders.
  assert.deepEqual(readQueueItems([{ itemId: 'd', images: 1 }]), [
    { itemId: 'd', target: 'next-turn', text: '', images: 1, time: null },
  ]);
});

test('readQueueItems keeps only positive finite timestamps', () => {
  assert.equal(readQueueItems([{ itemId: 'a', text: 'x', time: 42 }])[0]?.time, 42);
  for (const time of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '42', null, {}]) {
    assert.equal(readQueueItems([{ itemId: 'b', text: 'x', time }])[0]?.time, null, String(time));
  }
});

test('readQueueItems drops entries without an identity or content', () => {
  const payload = [
    null,
    'text',
    42,
    [],
    { text: '没有 id' },
    { itemId: '', text: '空 id' },
    { itemId: 'blank', text: '   ' },
    { itemId: 'empty', text: '' },
    { itemId: 'image-only', images: 2 },
    { itemId: 'ok', text: '留下我' },
  ];
  assert.deepEqual(
    readQueueItems(payload).map((entry) => entry.itemId),
    ['image-only', 'ok'],
  );
});

test('readQueueItems preserves the host order', () => {
  const payload = ['q1', 'q2', 'q3'].map((itemId) => ({ itemId, text: itemId }));
  assert.deepEqual(
    readQueueItems(payload).map((entry) => entry.itemId),
    ['q1', 'q2', 'q3'],
  );
});

test('queueItemLabel flattens whitespace to one line', () => {
  assert.equal(queueItemLabel(item({ text: '  检查\n 一下\t构建  ' })), '检查 一下 构建');
  assert.equal(queueItemLabel(item({ text: 'a\r\n\r\nb' })), 'a b');
});

test('queueItemLabel falls back to the image count and the empty marker', () => {
  assert.equal(queueItemLabel(item({ text: '', images: 2 })), '图片 ×2');
  assert.equal(queueItemLabel(item({ text: ' \n ', images: 3 })), '图片 ×3');
  assert.equal(queueItemLabel(item({ text: '', images: 0 })), '（空消息）');
  assert.equal(queueItemLabel(null), '');
  assert.equal(queueItemLabel(undefined), '');
});

test('queueItemLabel truncates at the limit with an ellipsis', () => {
  assert.equal(QUEUE_TEXT_MAX, 40);
  const exact = '字'.repeat(QUEUE_TEXT_MAX);
  assert.equal(queueItemLabel(item({ text: exact })), exact);

  const long = queueItemLabel(item({ text: '字'.repeat(QUEUE_TEXT_MAX + 1) }));
  assert.equal(long.length, QUEUE_TEXT_MAX);
  assert.equal(long, '字'.repeat(QUEUE_TEXT_MAX - 1) + '…');

  assert.equal(queueItemLabel(item({ text: 'abcdefg' }), 5), 'abcd…');
  // Degenerate limits still leave one character plus the ellipsis.
  assert.equal(queueItemLabel(item({ text: 'abc' }), 0), 'a…');
  assert.equal(queueItemLabel(item({ text: 'abc' }), -4), 'a…');
});

test('visibleQueueItems collapses to the first rows and expands to all', () => {
  assert.equal(QUEUE_COLLAPSED_ROWS, 3);
  const five = ['q1', 'q2', 'q3', 'q4', 'q5'].map((itemId) => item({ itemId, text: itemId }));

  assert.deepEqual(visibleQueueItems(five, false).map((row) => row.itemId), ['q1', 'q2', 'q3']);
  assert.deepEqual(
    visibleQueueItems(five, true).map((row) => row.itemId),
    ['q1', 'q2', 'q3', 'q4', 'q5'],
  );
});

test('visibleQueueItems changes nothing at the collapse boundary', () => {
  const three = ['q1', 'q2', 'q3'].map((itemId) => item({ itemId, text: itemId }));
  assert.equal(visibleQueueItems(three, false).length, 3);
  assert.equal(visibleQueueItems(three, true).length, 3);

  const four = [...three, item({ itemId: 'q4' })];
  assert.equal(visibleQueueItems(four, false).length, QUEUE_COLLAPSED_ROWS);
  assert.equal(visibleQueueItems(four, true).length, 4);
});

test('visibleQueueItems handles a custom limit and an unusable list', () => {
  const five = ['q1', 'q2', 'q3', 'q4', 'q5'].map((itemId) => item({ itemId, text: itemId }));
  assert.deepEqual(visibleQueueItems([], false), []);
  assert.deepEqual(visibleQueueItems(null as unknown as QueueItem[], false), []);
  assert.deepEqual(visibleQueueItems(five, false, 1).map((row) => row.itemId), ['q1']);
  assert.deepEqual(visibleQueueItems(five, false, 0), []);
  assert.deepEqual(visibleQueueItems(five, false, -2), []);
  // Expanded returns a fresh array, so a caller may reorder it safely.
  const copy = visibleQueueItems(five, true);
  assert.notEqual(copy, five);
  assert.deepEqual(copy.map((row) => row.itemId), five.map((row) => row.itemId));
});

test('queueExpandLabel offers expand only while collapsed', () => {
  assert.equal(queueExpandLabel(5, false), '展开全部 5 条');
  assert.equal(queueExpandLabel(5, true), '收起');
  assert.equal(queueExpandLabel(4, false), '展开全部 4 条');
  assert.equal(queueExpandLabel(0, false), '展开全部 0 条');
  assert.equal(queueExpandLabel(-2, false), '展开全部 0 条');
});

test('queueHeaderLabel counts what is waiting', () => {
  assert.equal(queueHeaderLabel(3), '排队中 3 条');
  assert.equal(queueHeaderLabel(1), '排队中 1 条');
  assert.equal(queueHeaderLabel(0), '排队中 0 条');
  assert.equal(queueHeaderLabel(-4), '排队中 0 条');
});

test('a steered row is recognised so the strip stops offering 「提前」', () => {
  // 文案说的是「真的在等下一步」，不是「已经插入、显示没跟上」（0.4.67）。
  assert.equal(QUEUE_STEERED_LABEL, '下一步插入');
  assert.equal(queueItemSteered(item({ target: 'next-step' })), true);
  assert.equal(queueItemSteered(item({ target: 'next-turn' })), false);
  assert.equal(queueItemSteered(null), false);
  assert.equal(queueItemSteered(undefined), false);
  // The payload round-trip keeps the flag the strip reads.
  assert.equal(queueItemSteered(readQueueItems([{ itemId: 'a', target: 'next-step', text: 'x' }])[0]), true);
  assert.equal(queueItemSteered(readQueueItems([{ itemId: 'a', text: 'x' }])[0]), false);
});

test('a plugin payload with junk rows renders only the usable ones', () => {
  const payload = {
    queue: [
      { itemId: 'q1', target: 'next-turn', text: '跑一下 tsc', images: 0, time: 1_700_000_000_000 },
      { itemId: 'q2', target: 'next-step', text: '', images: 1, time: null },
      { text: 'missing id' },
      null,
    ],
  };
  const items = readQueueItems(payload.queue);
  assert.equal(items.length, 2);
  assert.equal(queueHeaderLabel(items.length), '排队中 2 条');
  assert.equal(queueExpandLabel(items.length, false), '展开全部 2 条');
  assert.equal(items[0] && queueItemLabel(items[0]), '跑一下 tsc');
  assert.equal(items[1] && queueItemLabel(items[1]), '图片 ×1');
  assert.deepEqual(visibleQueueItems(items, false).map((row) => row.itemId), ['q1', 'q2']);
});

test('a landed user message drops its own row and keeps the others', () => {
  const rows = [item({ itemId: 'm-1' }), item({ itemId: 'm-2', target: 'next-step' })];
  const after = dropQueueItem(rows, 'm-2');
  assert.deepEqual(after.map((row) => row.itemId), ['m-1']);
  // No match (the row is already gone) returns the same array, so React does
  // not re-render the strip on every unrelated message.
  assert.equal(dropQueueItem(after, 'm-2'), after);
  assert.equal(dropQueueItem(rows, undefined), rows);
});
