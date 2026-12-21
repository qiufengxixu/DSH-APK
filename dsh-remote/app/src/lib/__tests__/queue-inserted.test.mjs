/**
 * 「已插入」：消息已经进对话，宿主还没从 inbox 摘掉那段空窗里，队列行不能继续
 * 显示「待插入」。
 *
 * Run: node --test src/lib/__tests__/queue-inserted.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

const { insertedQueueItems, queueItemInserted } = sourceLoader()('queue');

const row = (overrides = {}) => ({
  itemId: 'item-1',
  target: 'next-step',
  text: '把设置页那三行挪一下',
  images: 0,
  time: 1000,
  ...overrides,
});

test('a landed message with the same id marks the row', () => {
  const queue = [row()];
  const landed = [{ id: 'item-1', text: '完全不同的文字', time: 2000 }];
  assert.deepEqual(insertedQueueItems(queue, landed), ['item-1']);
});

test('a host that omits data.id is still matched by text', () => {
  const queue = [row()];
  // 注入时的 user/message 只有 source.rpcId，和 inbox 的 message.id 对不上。
  const landed = [{ text: '把设置页那三行挪一下', time: 4000 }];
  assert.deepEqual(insertedQueueItems(queue, landed), ['item-1']);
});

test('the same text from before the row was queued does not count', () => {
  const queue = [row({ time: 10_000 })];
  const landed = [{ text: '把设置页那三行挪一下', time: 2000 }];
  assert.deepEqual(insertedQueueItems(queue, landed), []);
});

test('whitespace differences do not hide a match', () => {
  const queue = [row({ text: '把设置页\n那三行   挪一下' })];
  const landed = [{ text: '把设置页 那三行 挪一下', time: 5000 }];
  assert.deepEqual(insertedQueueItems(queue, landed), ['item-1']);
});

test('only the matching row is marked', () => {
  const queue = [row({ target: 'next-turn' }), row({ itemId: 'item-2', text: '另一条', time: 8000 })];
  assert.deepEqual(insertedQueueItems(queue, [{ id: 'item-1', text: '', time: 9000 }]), ['item-1']);
});

test('marks survive while the host still lists the row', () => {
  const queue = [row()];
  assert.deepEqual(insertedQueueItems(queue, [], ['item-1']), ['item-1']);
});

test('marks die with the row the host dropped', () => {
  assert.deepEqual(insertedQueueItems([], [], ['item-1']), []);
});

test('queueItemInserted reads the set', () => {
  assert.equal(queueItemInserted(row(), ['item-1']), true);
  assert.equal(queueItemInserted(row(), ['item-2']), false);
  assert.equal(queueItemInserted(undefined, ['item-1']), false);
});
