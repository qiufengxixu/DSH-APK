/**
 * line-prefs：线路顺序 / 只用某一条 / 持久化，以及「按顺序探测」的编排。
 *
 * 用 sourceLoader 跑（模块里 import 了 AsyncStorage，node 直接加载不了真的包），
 * 探测函数是注入的假实现，所以不碰网络。
 *
 * Run: node --test src/lib/__tests__/line-prefs.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classifyOrigin } from '../origin-race.ts';
import { sourceLoader } from './load-source.mjs';

function fakeStorage() {
  const store = new Map();
  const module = {
    async getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async setItem(key, value) {
      store.set(key, value);
    },
    async removeItem(key) {
      store.delete(key);
    },
  };
  module.default = module;
  return { module, store };
}

function setup() {
  const storage = fakeStorage();
  const load = sourceLoader({
    '@react-native-async-storage/async-storage': storage.module,
  });
  return { prefs: load('line-prefs'), storage };
}

/** 一个假的「探测」：只有 reachable 里的地址会应答，并按传入顺序返回第一个。 */
function fakeRace(reachable, calls = []) {
  return async (origins, options) => {
    calls.push({ origins: [...origins], timeoutMs: options?.timeoutMs });
    const hit = origins.find((url) => reachable.includes(url));
    return hit === undefined ? null : { origin: hit };
  };
}

const LAN = 'http://192.168.1.4:8790';
const TS = 'http://100.100.163.121:8790';
const PUB = 'https://dev.u00000.nyat.app:29191';
/* ------------------------------------------------------------ 数据形状 */

test('normalizeLinePrefs drops junk, duplicates and empty lists', () => {
  const { prefs } = setup();
  assert.deepEqual(prefs.normalizeLinePrefs(['lan', 'public', 'lan']).order, ['lan', 'public']);
  assert.deepEqual(prefs.normalizeLinePrefs(['nonsense']).order, ['lan', 'public', 'tailscale']);
  assert.deepEqual(prefs.normalizeLinePrefs(undefined).order, ['lan', 'public', 'tailscale']);
  assert.deepEqual(prefs.normalizeLinePrefs({ order: ['public', 'lan'] }).order, ['public', 'lan']);
  // 顺序保留（不是排序后的固定值）
  assert.deepEqual(prefs.normalizeLinePrefs(['public']).order, ['public']);
});

test('labels and predicates answer what the settings card shows', () => {
  const { prefs } = setup();
  assert.equal(prefs.linePrefsLabel({ order: ['lan', 'public'] }), '局域网 → 公网');
  assert.equal(prefs.linePrefsLabel({ order: ['lan', 'public'] }, '樱花 frp'), '局域网 → 樱花 frp');
  assert.equal(prefs.linePrefsLabel(null), '局域网 → 公网 → Tailscale');
  assert.equal(prefs.isDefaultLinePrefs({ order: ['lan', 'public', 'tailscale'] }), true);
  assert.equal(prefs.isDefaultLinePrefs({ order: ['lan', 'tailscale'] }), false);
  assert.equal(prefs.isSingleLine({ order: ['public'] }), true);
  assert.equal(prefs.isSingleLine({ order: [] }), false);
  assert.equal(prefs.lineKindOfOrigin('overlay'), 'tailscale');
  assert.equal(prefs.lineKindOfOrigin('lan'), 'lan');
  assert.equal(prefs.lineKindOfOrigin('loopback'), 'lan');
  assert.equal(prefs.lineKindOfOrigin('public'), 'public');
});

/* ---------------------------------------------------------------- 选路 */

test('the default order tries LAN first and stops there', async () => {
  const { prefs } = setup();
  const calls = [];
  const choice = await prefs.raceByPrefs([LAN, TS, PUB], prefs.DEFAULT_LINE_PREFS, fakeRace([LAN, PUB], calls), { classify: classifyOrigin });
  assert.equal(choice.origin, LAN);
  // 第一条线路已经答上，后面的不探。
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].origins, [LAN]);
});

test('a custom order is honoured even when LAN would be closer', async () => {
  const { prefs } = setup();
  const calls = [];
  const choice = await prefs.raceByPrefs([LAN, PUB], { order: ['public', 'lan'] }, fakeRace([LAN, PUB], calls), { classify: classifyOrigin });
  assert.equal(choice.origin, PUB);
  assert.deepEqual(calls.map((call) => call.origins), [[PUB]]);
});

test('a line that is not in the order is never probed (只用某一条)', async () => {
  const { prefs } = setup();
  const calls = [];
  const choice = await prefs.raceByPrefs([LAN, PUB], { order: ['public'] }, fakeRace([LAN, PUB], calls), { classify: classifyOrigin });
  assert.equal(choice.origin, PUB);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].origins, [PUB], '局域网完全没被探测');
});

test('a dead first line falls through to the next one', async () => {
  const { prefs } = setup();
  const calls = [];
  const choice = await prefs.raceByPrefs([LAN, PUB], { order: ['lan', 'public'] }, fakeRace([PUB], calls), { classify: classifyOrigin });
  assert.equal(choice.origin, PUB);
  assert.deepEqual(calls.map((call) => call.origins), [[LAN], [PUB]]);
  assert.equal(calls[0].timeoutMs, prefs.LINE_STAGE_TIMEOUT_MS);
});

test('nothing reachable at all resolves null instead of throwing', async () => {
  const { prefs } = setup();
  const choice = await prefs.raceByPrefs([LAN, TS, PUB], { order: ['lan', 'tailscale', 'public'] }, fakeRace([]), { classify: classifyOrigin });
  assert.equal(choice, null);
});

test('duplicate origins and blank entries are filtered before racing', async () => {
  const { prefs } = setup();
  const calls = [];
  await prefs.raceByPrefs([LAN, LAN, '', '  ', TS], { order: ['lan'] }, fakeRace([], calls), { classify: classifyOrigin });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].origins, [LAN], '去重后只剩一个局域网地址');
});

/* ---------------------------------------------------------------- 存储 */

test('prefs persist, reload and clear', async () => {
  const { prefs, storage } = setup();
  assert.equal(await prefs.loadLinePrefs(), null);
  await prefs.saveLinePrefs({ order: ['public', 'lan'] });
  assert.deepEqual(await prefs.loadLinePrefs(), { order: ['public', 'lan'] });
  await prefs.clearLinePrefs();
  assert.equal(await prefs.loadLinePrefs(), null);
  // 坏数据当成没有设置（回默认），不抛错。
  storage.store.set('dshremote_lines_v1', 'not json');
  assert.equal(await prefs.loadLinePrefs(), null);
  storage.store.set('dshremote_lines_v1', JSON.stringify({ order: ['bogus'] }));
  assert.deepEqual(await prefs.loadLinePrefs(), { order: ['lan', 'public', 'tailscale'] });
});
