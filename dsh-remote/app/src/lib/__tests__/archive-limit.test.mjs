/**
 * Unit tests for the configurable archive cap (lib/archive-limit.ts).
 *
 * Run: node --test src/lib/__tests__/archive-limit.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { sourceLoader } from './load-source.mjs';

const MB = 1024 * 1024;

function setup(initial = {}) {
  const store = new Map(Object.entries(initial));
  const limit = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => (store.has(key) ? store.get(key) : null),
      setItem: async (key, value) => { store.set(key, value); },
      removeItem: async (key) => { store.delete(key); },
    },
  })('archive-limit');
  return { limit, store };
}

test('the default is 200 MB when nothing was ever saved', async () => {
  const { limit } = setup();
  assert.equal(await limit.loadArchiveTotalLimit(), 200 * MB);
  assert.equal(limit.archiveTotalLimit(), 200 * MB);
});

test('a saved choice is read back in bytes', async () => {
  const { limit, store } = setup({ dshremote_archive_limit_v1: String(500 * MB) });
  assert.equal(await limit.loadArchiveTotalLimit(), 500 * MB);
  assert.equal(store.size, 1);
});

test('junk far outside the range falls back to 200 MB instead of throwing', () => {
  const { limit } = setup();
  assert.equal(limit.normalizeArchiveLimit('nonsense'), 200 * MB);
  assert.equal(limit.normalizeArchiveLimit(-1), 200 * MB);
  assert.equal(limit.normalizeArchiveLimit(10 * MB), 200 * MB, 'too small');
  assert.equal(limit.normalizeArchiveLimit(Number.MAX_SAFE_INTEGER + 1), 200 * MB, 'beyond safe integers');
  assert.equal(limit.normalizeArchiveLimit(NaN), 200 * MB);
  assert.equal(limit.normalizeArchiveLimit(500 * MB), 500 * MB);
  // 0.4.71 起 32 GB 以上也算合法（「写多大就存多大」）。
  assert.equal(limit.normalizeArchiveLimit(64 * 1024 * MB), 64 * 1024 * MB);
});

test('saving updates the value used by planAppend straight away', async () => {
  const { limit } = setup();
  assert.equal(await limit.saveArchiveTotalLimit(1024 * MB), 1024 * MB);
  assert.equal(limit.archiveTotalLimit(), 1024 * MB);
  // 超出范围的写入被夹回默认值，而不是让档案系统收一个荒唐的上限
  assert.equal(await limit.saveArchiveTotalLimit(1), 200 * MB);
  assert.equal(limit.archiveTotalLimit(), 200 * MB);
});

test('the label reads MB below 1 GB and GB above it', () => {
  const { limit } = setup();
  assert.equal(limit.formatArchiveLimit(200 * MB), '200 MB');
  assert.equal(limit.formatArchiveLimit(512 * MB), '512 MB');
  assert.equal(limit.formatArchiveLimit(1024 * MB), '1 GB');
  assert.equal(limit.formatArchiveLimit(2048 * MB), '2 GB');
});

test('every choice offered by the settings card is acceptable', () => {
  const { limit } = setup();
  for (const mb of limit.ARCHIVE_LIMIT_CHOICES_MB) {
    assert.equal(limit.normalizeArchiveLimit(mb * MB), mb * MB, 'choice ' + mb + ' MB');
  }
});

test('a broken storage write keeps the value for this run', async () => {
  const limit = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async () => { throw new Error('boom'); },
      setItem: async () => { throw new Error('boom'); },
      removeItem: async () => { throw new Error('boom'); },
    },
  })('archive-limit');
  assert.equal(await limit.loadArchiveTotalLimit(), 200 * MB);
  assert.equal(await limit.saveArchiveTotalLimit(1024 * MB), 1024 * MB);
});

/* ------------------------------------------- 自定义上限（0.4.70，用户 2026-12-10） */

test('the presets stop at 8 GB; bigger values go through 自定义 / 无上限', () => {
  const { limit } = setup();
  assert.deepEqual([...limit.ARCHIVE_LIMIT_CHOICES_MB], [200, 500, 1024, 2048, 4096, 8192]);
  assert.equal(limit.normalizeArchiveLimit(8192 * MB), 8192 * MB);
  assert.equal(limit.formatArchiveLimit(8192 * MB), '8 GB');
  // 不在档位里也能存：自定义走的是同一个 normalize。
  assert.equal(limit.normalizeArchiveLimit(16384 * MB), 16384 * MB);
});

test('a typed GB value becomes bytes, and there is no product cap any more', () => {
  const { limit } = setup();
  assert.equal(limit.archiveLimitFromGbInput('2'), 2 * 1024 * MB);
  assert.equal(limit.archiveLimitFromGbInput('3.5'), Math.round(3.5 * 1024 * MB));
  assert.equal(limit.archiveLimitFromGbInput(' 3,5 GB '), Math.round(3.5 * 1024 * MB));
  assert.equal(limit.archiveLimitFromGbInput('32'), 32 * 1024 * MB);
  // 以前 32 GB 就是上限，现在「写多大就存多大」——只拦 JS 数字撑不住的那种。
  assert.equal(limit.archiveLimitFromGbInput('100'), 100 * 1024 * MB);
  assert.equal(limit.archiveLimitFromGbInput('4000'), 4000 * 1024 * MB);
});

test('a typed value that is not a number, or below the floor, is refused', () => {
  const { limit } = setup();
  assert.equal(limit.archiveLimitFromGbInput('0.01'), undefined, '50 MB 以下');
  assert.equal(limit.archiveLimitFromGbInput(''), undefined);
  assert.equal(limit.archiveLimitFromGbInput('abc'), undefined);
  assert.equal(limit.archiveLimitFromGbInput('-2'), undefined);
  assert.equal(limit.archiveLimitFromGbInput('9007199254740992'), undefined, '超过安全整数');
});

test('the dialog opens with the current value, without trailing zeros', () => {
  const { limit } = setup();
  assert.equal(limit.archiveLimitGbText(2048 * MB), '2');
  assert.equal(limit.archiveLimitGbText(4096 * MB), '4');
  assert.equal(limit.archiveLimitGbText(Math.round(3.5 * 1024 * MB)), '3.5');
  assert.equal(limit.archiveLimitGbText(300 * MB), '0.29');
});

test('a custom value survives a save/load round trip', async () => {
  const { limit, store } = setup();
  const custom = Math.round(12.5 * 1024 * MB);
  assert.equal(await limit.saveArchiveTotalLimit(custom), custom);
  assert.equal(store.get('dshremote_archive_limit_v2:local'), String(custom));
  // 重新载入（新进程）读回来的还是它
  const again = setup({ 'dshremote_archive_limit_v2:local': store.get('dshremote_archive_limit_v2:local') });
  assert.equal(await again.limit.loadArchiveTotalLimit(), custom);
  assert.equal(again.limit.formatArchiveLimit(custom), '12.5 GB');
});

/* ------------------------------------------------- 「无上限」真的能存能读（0.4.71） */

test('unlimited is Infinity, survives storage, and reads back as 「无上限」', async () => {
  const { limit, store } = setup();
  assert.equal(await limit.saveArchiveTotalLimit(limit.ARCHIVE_LIMIT_UNLIMITED), limit.ARCHIVE_LIMIT_UNLIMITED);
  assert.equal(store.get('dshremote_archive_limit_v2:local'), 'Infinity');
  const again = setup({ 'dshremote_archive_limit_v2:local': 'Infinity' });
  assert.equal(await again.limit.loadArchiveTotalLimit(), limit.ARCHIVE_LIMIT_UNLIMITED);
  assert.equal(again.limit.archiveTotalLimit(), Infinity);
  assert.equal(again.limit.formatArchiveLimit(Infinity), '无上限');
  assert.equal(again.limit.archiveLimitGbText(Infinity), '', '输入框留空，不预填 Infinity');
});

test('unlimited is a legal value while a huge finite one is not', () => {
  const { limit } = setup();
  assert.equal(limit.isArchiveLimitBytes(limit.ARCHIVE_LIMIT_UNLIMITED), true);
  assert.equal(limit.isArchiveLimitBytes(4000 * 1024 * MB), true);
  assert.equal(limit.isArchiveLimitBytes(Number.MAX_SAFE_INTEGER), true);
  assert.equal(limit.isArchiveLimitBytes(Number.MAX_SAFE_INTEGER + 1), false);
});

