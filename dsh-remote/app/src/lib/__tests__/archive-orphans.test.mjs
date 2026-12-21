/**
 * 「自动删除无效会话」：勾上后，电脑上已经没有的对话，手机档案跟着删。
 *
 * Run: node --test src/lib/__tests__/archive-orphans.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

const { orphanArchiveIds } = sourceLoader()('archive-orphans');

const SESSIONS = [{ sessionId: 'a' }, { sessionId: 'b' }];

function call(overrides = {}) {
  return orphanArchiveIds({
    archiveIds: ['a', 'b', 'gone', 'also-gone'],
    sessions: SESSIONS,
    connected: true,
    loading: false,
    ...overrides,
  });
}

test('archives whose session is gone are the orphans', () => {
  assert.deepEqual(call(), ['gone', 'also-gone']);
});

test('nothing is decided while offline, loading, or with an empty list', () => {
  assert.deepEqual(call({ connected: false }), [], '断网时「找不到」只是没数据，不能删');
  assert.deepEqual(call({ loading: true }), [], '列表还没拉到，不能删');
  assert.deepEqual(call({ sessions: [] }), [], '列表为空（新账号/刚连上），不能删');
});

test('an archive kept in the list is never reported', () => {
  assert.deepEqual(call({ archiveIds: ['a', 'b'] }), []);
});

test('blank or junk ids are ignored instead of deleting something weird', () => {
  assert.deepEqual(call({ archiveIds: ['', 'a', 'gone'] }), ['gone']);
});
