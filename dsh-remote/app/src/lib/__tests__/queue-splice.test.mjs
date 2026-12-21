/**
 * 队列以宿主事件为准：`agent/inbox/spliced` → 队列数组（0.4.66）。
 *
 * Run: node --test src/lib/__tests__/queue-splice.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

const { spliceQueueItems, inboxQueueItem } = sourceLoader()('queue');

const row = (overrides = {}) => ({
  itemId: 'item-1',
  target: 'next-step',
  text: '把这条插进去',
  images: 0,
  time: 1000,
  ...overrides,
});

const message = (id, text) => ({ id, role: 'user', time: 2000, content: [{ type: 'text', text }] });

test('the row disappears the moment the host consumes it', () => {
  // 宿主注入时发的就是「拿掉 1 条、没有新插入」。
  const next = spliceQueueItems([row()], { target: 'next-step', start: 0, removedCount: 1, inserted: [] });
  assert.deepEqual(next, []);
});

test('an inserted message becomes a row of the same target', () => {
  const next = spliceQueueItems([], {
    target: 'next-step',
    start: 0,
    inserted: [message('m1', '插一句')],
  });
  assert.equal(next.length, 1);
  assert.deepEqual(next[0], {
    itemId: 'm1',
    target: 'next-step',
    text: '插一句',
    images: 0,
    time: 2000,
  });
});

test('next-turn rows stay ahead of next-step rows, whatever the event target', () => {
  const queue = [row({ itemId: 'turn-1', target: 'next-turn' }), row({ itemId: 'step-1' })];
  const next = spliceQueueItems(queue, {
    target: 'next-step',
    start: 1,
    inserted: [message('step-2', '第二条')],
  });
  assert.deepEqual(next.map((item) => item.itemId), ['turn-1', 'step-1', 'step-2']);
});

test('a start index past the end appends instead of losing the message', () => {
  const next = spliceQueueItems([row()], {
    target: 'next-step',
    start: 9,
    inserted: [message('m9', '迟到的插入')],
  });
  assert.deepEqual(next.map((item) => item.itemId), ['item-1', 'm9']);
});

test('removing more rows than exist never throws', () => {
  const next = spliceQueueItems([row()], { target: 'next-step', start: 0, removedCount: 5 });
  assert.deepEqual(next, []);
});

test('payloads that are not a splice are reported as unknown', () => {
  assert.equal(spliceQueueItems([], undefined), undefined);
  assert.equal(spliceQueueItems([], { target: 'elsewhere' }), undefined);
  assert.equal(spliceQueueItems([], 'nope'), undefined);
});

test('an inserted message counts images and joins text blocks', () => {
  const item = inboxQueueItem(
    { id: 'm2', time: 3000, content: [{ type: 'text', text: '看这个' }, { type: 'image', mediaType: 'image/png' }] },
    'next-turn',
  );
  assert.deepEqual(item, { itemId: 'm2', target: 'next-turn', text: '看这个', images: 1, time: 3000 });
});

test('junk insertions are dropped, not rendered as empty rows', () => {
  assert.equal(inboxQueueItem({ content: [] }, 'next-step'), undefined);
  assert.equal(inboxQueueItem({ id: 'm3', content: [] }, 'next-step'), undefined);
  const next = spliceQueueItems([], {
    target: 'next-step',
    start: 0,
    inserted: [{ id: 'm4', content: [{ type: 'image' }] }, { nope: true }],
  });
  assert.deepEqual(next.map((item) => item.itemId), ['m4'], '只有图片的消息也要留住');
});
