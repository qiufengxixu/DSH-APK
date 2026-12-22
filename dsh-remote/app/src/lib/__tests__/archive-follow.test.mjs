/**
 * 「持续下载全部对话」总开关：跨重启记住 + 只按开关判断状态。
 *
 * 用户 2026-12-07：设置页里只要有一条在持续就显示「停止」是错的；
 * 而且这个开关要自动对以后新建的对话生效。
 *
 * Run: node --test src/lib/__tests__/archive-follow.test.mjs
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { createStore } from 'zustand/vanilla';

import { sourceLoader, stubExpoFileSystem } from './load-source.mjs';

globalThis.fetch = async (url) => ({ ok: String(url).includes('/v1/health'), status: 200 });

function storageLoader(initial = {}) {
  const store = new Map(Object.entries(initial));
  const mod = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => (store.has(key) ? store.get(key) : null),
      setItem: async (key, value) => { store.set(key, value); },
      removeItem: async (key) => { store.delete(key); },
      getAllKeys: async () => [...store.keys()],
    },
  })('archive-follow');
  return { mod, store };
}

test('the switch defaults to off and round-trips through storage', async () => {
  const { mod, store } = storageLoader();
  assert.equal(mod.archiveFollowAll(), false, '还没读过时按关闭算');
  assert.equal(await mod.loadArchiveFollowAll(), false);
  await mod.saveArchiveFollowAll(true);
  assert.equal(mod.archiveFollowAll(), true);
  assert.equal(store.get('dshremote_archive_follow_all_v2:local'), '1');
  await mod.saveArchiveFollowAll(false);
  assert.equal(mod.archiveFollowAll(), false);
  assert.equal(store.has('dshremote_archive_follow_all_v2:local'), false, '关掉时删键，不留垃圾');
});

test('a previously saved "on" is read back on launch', async () => {
  const { mod } = storageLoader({ dshremote_archive_follow_all_v1: '1' });
  assert.equal(await mod.loadArchiveFollowAll(), true);
  assert.equal(mod.archiveFollowAll(), true);
});

test('a broken storage read falls back to off instead of throwing', async () => {
  const mod = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async () => { throw new Error('boom'); },
      setItem: async () => { throw new Error('boom'); },
      removeItem: async () => { throw new Error('boom'); },
    },
  })('archive-follow');
  assert.equal(await mod.loadArchiveFollowAll(), false);
  await mod.saveArchiveFollowAll(true);
  assert.equal(mod.archiveFollowAll(), true, '写失败也保留这次运行的值');
});

/**
 * 会真记账的假文件系统（和 archives.test.mjs 同一种思路，这里只要够用）。
 * `stubExpoFileSystem` 里文件一律「不存在」，而 archives.ts 见到档案文件没了会把
 * 索引项删掉 —— 那会把这个测试要验的「转成持续」冲掉。
 */
function fakeArchiveFileSystem(seedFiles = {}) {
  const files = new Map(Object.entries(seedFiles));
  const uriOf = (parts) => parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
  class Directory {
    constructor(...parts) { this.uri = uriOf(parts); }
    create() {}
    list() { return []; }
    createFile(name) { const file = new File(this, name); files.set(file.uri, ''); return file; }
  }
  class File {
    constructor(...parts) { this.uri = uriOf(parts); }
    get exists() { return files.has(this.uri); }
    get size() { return files.has(this.uri) ? Buffer.byteLength(files.get(this.uri), 'utf8') : 0; }
    create(options) { if (options?.intermediates !== true || !files.has(this.uri)) files.set(this.uri, files.get(this.uri) ?? ''); }
    async write(content, options) {
      const previous = options?.append === true ? files.get(this.uri) ?? '' : '';
      files.set(this.uri, previous + content);
    }
    async text() { return files.get(this.uri) ?? ''; }
    delete() { files.delete(this.uri); }
    async move(target, options) {
      if (files.has(target.uri) && options?.overwrite !== true) throw new Error('already exists');
      files.set(target.uri, files.get(this.uri) ?? '');
      files.delete(this.uri);
    }
    async base64() { return ''; }
  }
  return {
    module: {
      Directory,
      File,
      Paths: { document: new Directory('file:///document'), cache: new Directory('file:///cache') },
      EncodingType: { UTF8: 'utf8', Base64: 'base64' },
    },
    files,
  };
}

function storeHarness(fs = stubExpoFileSystem()) {
  class FakeClient {
    static latest;
    constructor() { FakeClient.latest = this; this.followCalls = []; }
    on() { return () => {}; }
    async health() { return { protocol: 1 }; }
    async host() { return { name: 'fixture', hostId: 'host', capabilities: { e2e: true } }; }
    async listSessions() { return { items: [] }; }
    async models() { return {}; }
    async getSession() { return { header: {}, state: { active: true, running: false } }; }
    async openSession() {}
    async closeSession() {}
    async history() { return { records: [], hasMore: false }; }
    connectEvents() {}
    disconnect() {}
  }
  const config = {
    loadToken: async () => 'token', clearToken: async () => {}, saveToken: async () => {},
    loadHostToken: async () => null, saveHostToken: async () => {}, clearHostToken: async () => {},
    loadConnectionMeta: async () => ({ baseUrl: 'http://localhost:18890', deviceId: 'phone', deviceName: 'phone' }),
    clearConnectionMeta: async () => {}, saveConnectionMeta: async () => {},
    loadDeviceId: async () => null, saveDeviceId: async () => {},
    defaultDeviceName: () => 'phone', appVersion: () => 'test', platformName: () => 'android', getClientTimeZone: () => 'UTC',
  };
  const storage = new Map();
  const { useRemoteStore } = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => storage.get(key) ?? null,
      setItem: async (key, value) => { storage.set(key, value); },
      removeItem: async (key) => { storage.delete(key); },
      getAllKeys: async () => [...storage.keys()],
    },
    './client': { RemoteClient: FakeClient },
    './config': config,
    'expo-file-system': fs,
    zustand: { create: () => (init) => createStore(init) },
  })('store');
  return { store: useRemoteStore, actions: useRemoteStore.getState().actions, storage, FakeClient };
}

test('turning the switch on and off only looks at the switch itself', async () => {
  const { store, actions, storage } = storeHarness();
  assert.equal(store.getState().archiveFollowAll, false);
  await actions.setArchiveFollowAll(true);
  assert.equal(store.getState().archiveFollowAll, true);
  assert.equal(storage.get('dshremote_archive_follow_all_v2:local'), '1');
  // 没有会话时不需要联网也能开关（离线也能先把意愿记下）
  await actions.setArchiveFollowAll(false);
  assert.equal(store.getState().archiveFollowAll, false);
  assert.equal(storage.has('dshremote_archive_follow_all_v2:local'), false);
});

/* ----------------------- 0.4.83：「清空重下」不能把持续下载弄丢（bug 回归） */

test('shouldFollowArchive：看开关，不看档案是怎么建的；用户单独停过的不跟', () => {
  const { mod } = storageLoader();
  const decision = mod.shouldFollowArchive;
  assert.equal(decision({ followAll: true, projectFollowed: false }), true, '总开关开着 → 持续');
  assert.equal(decision({ followAll: false, projectFollowed: true }), true, '项目持续开着 → 持续');
  assert.equal(decision({ followAll: false, projectFollowed: false }), false, '都没开 → 不持续');
  assert.equal(decision({ followAll: true, projectFollowed: false, stopped: true }), false, '用户单独停过 → 不跟');
  assert.equal(decision({ followAll: false, projectFollowed: false, force: true }), true, '手动点「持续下载」→ 跟');
  assert.equal(decision({ followAll: true, projectFollowed: false, stopped: true, force: true }), true, '手动点持续能盖掉「停过」');
});

/** 造一条「已经下过的快照档案」，写进索引（App 的索引就在 AsyncStorage 里）。 */
function seedSnapshotArchive(storage, followAll) {
  if (followAll) storage.set('dshremote_archive_follow_all_v1', '1');
  storage.set(
    'dshremote_archives_v1',
    JSON.stringify({
      a: {
        title: '素材是这两个',
        projectId: 'ws1',
        mode: 'snapshot',
        savedAt: 1,
        lastSeq: 5,
        bytes: 100,
        events: 1,
        firstSeq: 1,
        updatedAt: 1,
        truncated: false,
        file: 'archives/a.jsonl',
      },
    }),
  );
}

test('总开关开着时，「下载」新建的档案直接就是持续（不再退回快照）', async () => {
  const h = storeHarness(fakeArchiveFileSystem({ 'file:///document/archives/a.jsonl': '{"type":"user/message"}\n' }).module);
  seedSnapshotArchive(h.storage, true);
  await h.actions.restore();
  // 宿主上这条会话又有新内容了（seq 9）。
  h.FakeClient.latest.history = async () => ({
    records: [{
      type: 'event',
      event: { type: 'user/message', seq: 9, time: 1767000900000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续说两句' }] } },
    }],
    hasMore: false,
  });
  await h.actions.archiveDownload('a', 'snapshot');
  assert.equal(h.store.getState().archives.a.mode, 'follow', '开关开着 → 应该转成持续');
  assert.equal(h.store.getState().archives.a.followStopped, undefined);
  const index = JSON.parse(h.storage.get('dshremote_archives_v2:host'));
  assert.equal(index.a.mode, 'follow', '索引里也得是持续（重启后才不会丢）');
});

test('开关关着时，「下载」仍然是快照（不偷偷跟随）', async () => {
  const h = storeHarness(fakeArchiveFileSystem({ 'file:///document/archives/a.jsonl': '{"type":"user/message"}\n' }).module);
  seedSnapshotArchive(h.storage, false);
  await h.actions.restore();
  h.FakeClient.latest.history = async () => ({
    records: [{
      type: 'event',
      event: { type: 'user/message', seq: 9, time: 1767000900000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续说两句' }] } },
    }],
    hasMore: false,
  });
  await h.actions.archiveDownload('a', 'snapshot');
  assert.equal(h.store.getState().archives.a.mode, 'snapshot');
});

test('用户单独停过的那条：总开关开着也不会被转回持续', async () => {
  const h = storeHarness(fakeArchiveFileSystem({ 'file:///document/archives/a.jsonl': '{"type":"user/message"}\n' }).module);
  seedSnapshotArchive(h.storage, true);
  const index = JSON.parse(h.storage.get('dshremote_archives_v1'));
  index.a.followStopped = true;
  h.storage.set('dshremote_archives_v1', JSON.stringify(index));
  await h.actions.restore();
  h.FakeClient.latest.history = async () => ({
    records: [{
      type: 'event',
      event: { type: 'user/message', seq: 9, time: 1767000900000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续说两句' }] } },
    }],
    hasMore: false,
  });
  await h.actions.archiveDownload('a', 'snapshot');
  assert.equal(h.store.getState().archives.a.mode, 'snapshot', '「停过」要尊重');
  assert.equal(h.store.getState().archives.a.followStopped, true);
});
