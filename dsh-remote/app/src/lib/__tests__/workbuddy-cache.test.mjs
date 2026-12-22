/**
 * 最后一次网关检测的结果：跨页面 / 跨重启保留，只存结果不存密码。
 *
 * Run: node --test src/lib/__tests__/workbuddy-cache.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

function loader(initial = {}, broken = false) {
  const store = new Map(Object.entries(initial));
  const mod = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => {
        if (broken) throw new Error('boom');
        return store.has(key) ? store.get(key) : null;
      },
      setItem: async (key, value) => {
        if (broken) throw new Error('boom');
        store.set(key, value);
      },
      removeItem: async (key) => {
        if (broken) throw new Error('boom');
        store.delete(key);
      },
    },
  })('workbuddy-cache');
  return { mod, store };
}

const CHECK = {
  ok: false,
  checkedAt: 1796611862602,
  mode: 'panel',
  items: [
    { id: 'gateway', name: '网关在线', ok: true, ms: 38, detail: '7 个账号 / 7 就绪 / cn' },
    { id: 'login', name: '面板登录', ok: false, ms: 12, detail: '401 密码错误' },
  ],
  summary: { models: 24, modelsReady: 23, cooling: 3 },
  models: [
    {
      model: 'deepseek-v4.1-flash',
      realm: 'cn',
      ready: true,
      usable: 4,
      total: 7,
      status: '可用',
      until: 1796629960,
      remaining: 14885,
      detail: [
        { name: 'account2@example.com', status: '模型限流', until: 1796698395, remaining: 83320 },
      ],
    },
  ],
  credits: [
    {
      name: 'alpha',
      realm: 'intl',
      remain: 470,
      size: 500,
      used: 30,
      updatedAt: 1796610000,
      packages: [
        { name: 'Bonus Pack', remain: 30, expiresAt: 1799291081 },
        { name: 'Free Plan', remain: 440, expiresAt: null },
      ],
    },
    {
      name: 'broken',
      remain: 0,
      size: 0,
      used: 0,
      updatedAt: null,
      packages: [],
      error: '上游超时',
    },
  ],
};

test('a saved check round-trips through storage', async () => {
  const { mod, store } = loader();
  assert.equal(await mod.loadWorkBuddyCheck(), undefined, '没存过就是 undefined');
  await mod.saveWorkBuddyCheck(CHECK);
  assert.ok(store.has('dshremote_workbuddy_check_v2:local'));
  assert.equal(mod.lastWorkBuddyCheck().checkedAt, CHECK.checkedAt, '同步读立刻可用');
  const loaded = await mod.loadWorkBuddyCheck();
  assert.deepEqual(loaded, CHECK);
});

test('clearing removes the record', async () => {
  const { mod, store } = loader();
  await mod.saveWorkBuddyCheck(CHECK);
  await mod.clearWorkBuddyCheck();
  assert.equal(store.has('dshremote_workbuddy_check_v2:local'), false);
  assert.equal(mod.lastWorkBuddyCheck(), undefined);
});

test('a corrupt or foreign record is ignored instead of throwing', async () => {
  const { mod } = loader({ 'dshremote_workbuddy_check_v2:local': '{"nope":true}' });
  assert.equal(await mod.loadWorkBuddyCheck(), undefined);
  const { mod: brokenMod } = loader({ 'dshremote_workbuddy_check_v2:local': 'not json' }, true);
  assert.equal(await brokenMod.loadWorkBuddyCheck(), undefined);
  await brokenMod.saveWorkBuddyCheck(CHECK);
  assert.equal(brokenMod.lastWorkBuddyCheck().checkedAt, CHECK.checkedAt, '写失败也保留这次运行的值');
});

test('parseStoredWorkBuddyCheck drops junk rows but keeps usable ones', () => {
  const { mod } = loader();
  const parsed = mod.parseStoredWorkBuddyCheck(JSON.stringify({
    ok: true,
    checkedAt: 1796611862602,
    mode: 'public',
    items: [
      { id: 'gateway', ok: true, ms: 5, detail: 'ok' },
      { id: 42, ok: true },
      { id: 'login', ok: 'yes' },
      null,
    ],
    models: [
      { model: 'm1', realm: 'intl', ready: true, usable: 1, total: 1, status: '可用', detail: 'junk' },
      { nope: true },
    ],
    credits: [
      { name: 'alpha', realm: 'cn', remain: 470, size: 500, used: 30, updatedAt: 1796610000, packages: [{ name: 'Bonus Pack', remain: 30, expiresAt: 1799291081 }, { name: 42 }] },
      { remain: 10 },
      null,
    ],
  }));
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].id, 'gateway');
  assert.equal(parsed.items[0].name, 'gateway', '没有 name 时用 id 顶上');
  assert.equal(parsed.models.length, 1);
  assert.equal(parsed.models[0].realm, 'intl');
  assert.deepEqual(parsed.models[0].detail, [], 'detail 不是数组就清空');
  assert.equal(parsed.credits.length, 1);
  assert.equal(parsed.credits[0].name, 'alpha');
  assert.equal(parsed.credits[0].realm, 'cn');
  assert.equal(parsed.credits[0].packages.length, 1);
  assert.equal(parsed.credits[0].packages[0].expiresAt, 1799291081);
  assert.equal(parsed.mode, 'public');
});

test('a record without items or timestamp is not a check', () => {
  const { mod } = loader();
  assert.equal(mod.parseStoredWorkBuddyCheck(''), undefined);
  assert.equal(mod.parseStoredWorkBuddyCheck(null), undefined);
  assert.equal(mod.parseStoredWorkBuddyCheck({ checkedAt: 1, items: [] }), undefined);
  assert.equal(mod.parseStoredWorkBuddyCheck({ items: [{ id: 'x', ok: true }] }), undefined);
});
