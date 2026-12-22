/**
 * 「自动删除无效会话」的开关：默认关、跨重启记住、只认自己。
 *
 * Run: node --test src/lib/__tests__/archive-auto-orphans.test.mjs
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
  })('archive-follow');
  return { mod, store };
}

test('the switch defaults to off and round-trips through storage', async () => {
  const { mod, store } = loader();
  assert.equal(mod.archiveAutoDeleteOrphans(), false, '没读过时按关算');
  assert.equal(await mod.loadArchiveAutoDeleteOrphans(), false);
  await mod.saveArchiveAutoDeleteOrphans(true);
  assert.equal(mod.archiveAutoDeleteOrphans(), true);
  assert.equal(store.get('dshremote_archive_auto_orphans_v2:local'), '1');
  await mod.saveArchiveAutoDeleteOrphans(false);
  assert.equal(mod.archiveAutoDeleteOrphans(), false);
  assert.equal(store.has('dshremote_archive_auto_orphans_v2:local'), false, '关掉时删键，不留垃圾');
});

test('a previously saved "on" is read back on launch', async () => {
  const { mod } = loader({ 'dshremote_archive_auto_orphans_v2:local': '1' });
  assert.equal(await mod.loadArchiveAutoDeleteOrphans(), true);
});

test('a broken storage read falls back to off', async () => {
  const { mod } = loader({}, true);
  assert.equal(await mod.loadArchiveAutoDeleteOrphans(), false);
  await mod.saveArchiveAutoDeleteOrphans(true);
  assert.equal(mod.archiveAutoDeleteOrphans(), true, '写失败也保留这次运行的值');
});

test('the follow-all switch and this one do not read each other', async () => {
  const { mod } = loader({ dshremote_archive_follow_all_v1: '1' });
  assert.equal(await mod.loadArchiveAutoDeleteOrphans(), false, '只开了持续下载，不代表要自动删');
  assert.equal(await mod.loadArchiveFollowAll(), true);
});
