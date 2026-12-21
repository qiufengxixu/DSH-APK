/**
 * 进对话先用本地档案铺第一屏：只有「能证明电脑上没有新内容」才允许。
 *
 * Run: node --test src/lib/__tests__/archive-seed.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

const { shouldSeedArchive } = sourceLoader()('archive-seed');

const entry = (overrides = {}) => ({
  title: '设置页',
  projectId: null,
  mode: 'snapshot',
  savedAt: 1000,
  lastSeq: 669,
  bytes: 1024,
  events: 669,
  firstSeq: 1,
  updatedAt: 1000,
  truncated: false,
  hostUpdatedAt: 5000,
  hostId: 'host-a',
  ...overrides,
});

const base = (overrides = {}) => ({
  entry: entry(),
  rowUpdatedAt: 5000,
  behind: false,
  archiveHostId: 'host-a',
  currentHostId: 'host-a',
  ...overrides,
});

test('a downloaded conversation with nothing new is seeded', () => {
  assert.equal(shouldSeedArchive(base()), true);
});

test('no archive means nothing to seed', () => {
  assert.equal(shouldSeedArchive(base({ entry: undefined })), false);
  assert.equal(shouldSeedArchive(base({ entry: null })), false);
});

test('an empty archive is not worth a disk read', () => {
  assert.equal(shouldSeedArchive(base({ entry: entry({ events: 0 }) })), false);
});

test('new content on the host means the archive has a hole — do not seed', () => {
  // 列表里的更新时间比档案里最新事件晚 10 分钟：中间那段还没下。
  assert.equal(shouldSeedArchive(base({ rowUpdatedAt: 5000 + 600_000 })), false);
});

test('the live stream saying 「有新内容」 wins over the timestamp', () => {
  assert.equal(shouldSeedArchive(base({ behind: true })), false);
});

test('without both clocks there is no proof, so no seed', () => {
  assert.equal(shouldSeedArchive(base({ rowUpdatedAt: undefined })), false);
  assert.equal(shouldSeedArchive(base({ rowUpdatedAt: 0 })), false);
  assert.equal(shouldSeedArchive(base({ entry: entry({ hostUpdatedAt: 0 }) })), false);
  assert.equal(shouldSeedArchive(base({ entry: entry({ hostUpdatedAt: undefined }) })), false);
});

test('a few hundred ms of clock skew is not 「new content」', () => {
  assert.equal(shouldSeedArchive(base({ rowUpdatedAt: 5000 + 900 })), true);
});

test('an archive from another computer is not this conversation', () => {
  assert.equal(shouldSeedArchive(base({ archiveHostId: 'host-b' })), false);
  // 一边不知道是哪台机器时保持宽容（旧档案没有 hostId）。
  assert.equal(shouldSeedArchive(base({ archiveHostId: undefined })), true);
  assert.equal(shouldSeedArchive(base({ currentHostId: undefined })), true);
});
