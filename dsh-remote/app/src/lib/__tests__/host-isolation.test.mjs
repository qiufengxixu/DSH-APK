/**
 * 多电脑数据隔离 + 默认电脑打开规则（用户 2026-12-22）。
 *
 * 覆盖：
 *  - 离线档案 / 持续下载设置 / 上限 / 下载历史 按电脑分开存，互不串；
 *  - 切电脑时内存里的档案和「已下载」不会带到另一台；
 *  - 设了默认电脑：哪怕它连不上也打开它（显示它的离线快照），不弹选择器；
 *  - 没设默认：只有一台在线就打开它，多台在线才让用户选；
 *  - 下载开始时绑定的电脑作用域不会因为中途切电脑而记到另一台名下。
 *
 * Run: node --test src/lib/__tests__/host-isolation.test.mjs
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { createStore } from 'zustand/vanilla';

import { sourceLoader } from './load-source.mjs';

const MB = 1024 * 1024;

function fakeStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  const module = {
    getItem: async (key) => (store.has(key) ? store.get(key) : null),
    setItem: async (key, value) => { store.set(key, value); },
    removeItem: async (key) => { store.delete(key); },
    getAllKeys: async () => [...store.keys()],
  };
  module.default = module;
  return { module, store };
}

function fakeFileSystem() {
  const files = new Map();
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
    create() { if (!files.has(this.uri)) files.set(this.uri, ''); }
    async write(content, options) {
      const previous = options?.append === true ? files.get(this.uri) ?? '' : '';
      files.set(this.uri, previous + content);
    }
    async text() { return files.get(this.uri) ?? ''; }
    delete() { files.delete(this.uri); }
    async move(target, options) {
      if (files.has(target.uri) && options?.overwrite !== true) throw new Error('target exists');
      files.set(target.uri, files.get(this.uri) ?? '');
      files.delete(this.uri);
    }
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

function event(seq) {
  return {
    type: 'user/message',
    seq,
    time: 1767000000000 + seq,
    data: { role: 'user', content: [{ type: 'text', text: '第 ' + seq + ' 条' }], source: { kind: 'user', rpcId: 'r' + seq } },
  };
}

test('archive follow settings, limits and files are separate per computer', async () => {
  const storage = fakeStorage();
  const fs = fakeFileSystem();
  const load = sourceLoader({
    '@react-native-async-storage/async-storage': storage.module,
    'expo-file-system': fs.module,
  });
  const follow = load('archive-follow');
  const limits = load('archive-limit');
  const archives = load('archives');
  const format = load('archive-format');

  await follow.saveArchiveFollowAll(true, 'h1');
  assert.equal(follow.archiveFollowAll('h1'), true);
  assert.equal(follow.archiveFollowAll('h2'), false, 'h2 没开过，不能被 h1 带着开');
  assert.equal(await follow.loadArchiveFollowAll('h2'), false);
  await follow.saveFollowedProject('workspace:ws-1', true, 'h1');
  assert.equal(follow.isProjectFollowed('workspace:ws-1', 'h1'), true);
  assert.equal(follow.isProjectFollowed('workspace:ws-1', 'h2'), false);

  await limits.saveArchiveTotalLimit(500 * MB, 'h1');
  assert.equal(limits.archiveTotalLimit('h1'), 500 * MB);
  assert.equal(limits.archiveTotalLimit('h2'), 200 * MB, '另一台仍是默认 200 MB');
  assert.equal(await limits.loadArchiveTotalLimit('h2'), 200 * MB);

  // 同一个 sessionId 在两台电脑上各自一份，互不覆盖/删除。
  await archives.writeArchiveSnapshot({
    sessionId: 'same-id', title: 'A 的对话', items: format.toArchiveLines([event(1)]),
  }, 'h1');
  await archives.writeArchiveSnapshot({
    sessionId: 'same-id', title: 'B 的对话', items: format.toArchiveLines([event(1), event(2)]),
  }, 'h2');
  assert.equal((await archives.readArchive('same-id', { hostKey: 'h1' })).entry.title, 'A 的对话');
  assert.equal((await archives.readArchive('same-id', { hostKey: 'h2' })).entry.title, 'B 的对话');
  assert.equal((await archives.readArchive('same-id', { hostKey: 'h2' })).events.length, 2);
  await archives.deleteArchive('same-id', 'h1');
  assert.equal(await archives.readArchive('same-id', { hostKey: 'h1' }), null);
  assert.equal((await archives.readArchive('same-id', { hostKey: 'h2' })).entry.title, 'B 的对话',
    '删 h1 的档案不能动到 h2');
});

test('download history is separate per computer and 已下载 does not leak across', async () => {
  const storage = fakeStorage();
  const fs = fakeFileSystem();
  const load = sourceLoader({
    '@react-native-async-storage/async-storage': storage.module,
    'expo-file-system': fs.module,
    'expo-sharing': { isAvailableAsync: async () => false, shareAsync: async () => undefined },
    'react-native': { Platform: { OS: 'android' } },
  });
  const downloads = load('downloads');
  const state = load('use-downloads');
  const scope = load('host-scope');

  scope.setActiveHostKey('h1');
  fs.files.set('file:///document/downloads/报告.pdf', 'x');
  await downloads.saveDownloadHistory([
    { id: 'a', name: '报告.pdf', path: 'file:///document/downloads/报告.pdf', at: 1, target: 'share' },
  ], 'h1');
  await state.refreshDownloaded(true);
  assert.equal(state.isDownloaded('报告.pdf'), true, 'h1 下过');

  scope.setActiveHostKey('h2');
  assert.equal(state.getDownloadedRecords(), null, '切电脑立刻丢掉内存里的旧列表');
  assert.equal(state.isDownloaded('报告.pdf'), false, 'h2 不能显示成下过');
  await state.refreshDownloaded(true);
  assert.equal(state.isDownloaded('报告.pdf'), false);
  assert.deepEqual(await downloads.loadDownloadHistory('h2'), []);
  assert.equal((await downloads.loadDownloadHistory('h1')).length, 1, 'h1 的记录还在');

  scope.setActiveHostKey('h1');
  assert.equal(state.getDownloadedRecords()?.length, 1, '切回 h1 直接用内存里的列表，不用等重读');
  assert.equal(state.isDownloaded('报告.pdf'), true, '切回 h1 仍然认得');
});

test('a save keeps the computer it started on even if the active host changes mid-download', async () => {
  const storage = fakeStorage();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fs = fakeFileSystem();
  const File = class extends fs.module.File {
    static async downloadFileAsync(url, target) {
      await gate;
      fs.files.set(target.uri, 'bytes');
      return target;
    }
  };
  const load = sourceLoader({
    '@react-native-async-storage/async-storage': storage.module,
    'expo-file-system': { ...fs.module, File },
    'expo-sharing': { isAvailableAsync: async () => false, shareAsync: async () => undefined },
    'react-native': { Platform: { OS: 'android' } },
  });
  const downloads = load('downloads');
  const scope = load('host-scope');

  scope.setActiveHostKey('h1');
  const pending = downloads.saveDownload({ url: 'https://host/a.apk', filename: 'a.apk' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  scope.setActiveHostKey('h2');
  release();
  await pending;
  assert.equal((await downloads.loadDownloadHistory('h1')).length, 1, '记在开始时的 h1 名下');
  assert.deepEqual(await downloads.loadDownloadHistory('h2'), [], '不会记到中途切到的 h2 名下');
});

/* ------------------------------------------------ store：默认电脑与切换 */

function storeHarness(options = {}) {
  const storage = fakeStorage(options.storage ?? {});
  const tokens = new Map(options.tokens ?? []);
  const offline = new Set(options.offline ?? []);
  const sessionsByUrl = options.sessionsByUrl ?? {};
  const hostsByUrl = options.hostsByUrl ?? {
    'http://a:8790': { hostId: 'h1', name: '电脑 A' },
    'http://b:8790': { hostId: 'h2', name: '电脑 B' },
  };
  class FakeClient {
    static latest;
    constructor(opts = {}) {
      this.baseUrl = opts.baseUrl;
      this.handlers = new Map();
      FakeClient.latest = this;
    }
    on(kind, callback) {
      const list = this.handlers.get(kind) ?? new Set();
      list.add(callback);
      this.handlers.set(kind, list);
      return () => list.delete(callback);
    }
    async health() {
      if (offline.has(this.baseUrl)) throw Object.assign(new Error('network'), { code: 'network' });
      return { protocol: 1, hostId: hostsByUrl[this.baseUrl]?.hostId };
    }
    async host() {
      const entry = hostsByUrl[this.baseUrl];
      return { hostId: entry?.hostId, name: entry?.name, protocol: 1, capabilities: { e2e: true } };
    }
    async listSessions() { return { items: sessionsByUrl[this.baseUrl] ?? [] }; }
    async models() { return {}; }
    async getSession() { return { header: {}, state: { active: false, running: false } }; }
    async openSession() {}
    async closeSession() {}
    async history() { return { records: [], hasMore: false }; }
    connectEvents() {}
    disconnect() {}
  }
  const config = {
    loadToken: async () => null,
    saveToken: async () => {},
    clearToken: async () => {},
    loadHostToken: async (id) => tokens.get(id) ?? null,
    saveHostToken: async (id, value) => { tokens.set(id, value); },
    clearHostToken: async (id) => { tokens.delete(id); },
    loadConnectionMeta: async () => null,
    saveConnectionMeta: async () => {},
    clearConnectionMeta: async () => {},
    loadDeviceId: async () => null,
    saveDeviceId: async () => {},
    defaultDeviceName: () => '手机',
    appVersion: () => 'test',
    platformName: () => 'android',
    getClientTimeZone: () => 'UTC',
  };
  const fs = fakeFileSystem();
  const load = sourceLoader({
    '@react-native-async-storage/async-storage': storage.module,
    './client': { RemoteClient: FakeClient },
    './config': config,
    'expo-file-system': fs.module,
    zustand: { create: () => (init) => createStore(init) },
  });
  const { useRemoteStore: store } = load('store');
  return { store, actions: store.getState().actions, storage: storage.store, tokens, FakeClient, load, fs, offline };
}

const hostRecord = (hostId, name, baseUrl) => ({
  id: hostId, hostId, name, baseUrl, origins: [baseUrl], deviceId: 'phone', deviceName: '手机',
});

function twoHosts(extra = {}) {
  return {
    storage: {
      dshremote_hosts_v1: JSON.stringify([
        hostRecord('h1', '电脑 A', 'http://a:8790'),
        hostRecord('h2', '电脑 B', 'http://b:8790'),
      ]),
      ...extra,
    },
    tokens: [['h1', 'token-a'], ['h2', 'token-b']],
  };
}

test('a default computer that is offline is still opened (not replaced by another online one)', async () => {
  const seed = twoHosts({
    dshremote_default_host_v1: 'h1',
    'dshremote_offline_v2:h1': JSON.stringify({
      savedAt: 123,
      hostKey: 'h1',
      sessions: [{ sessionId: 'from-a', title: 'A 的离线列表', cwd: 'D:/a', active: true }],
    }),
  });
  const h = storeHarness({ ...seed, offline: ['http://a:8790'] });
  await h.actions.restore();
  const state = h.store.getState();
  assert.equal(state.hostScope, 'h1');
  assert.equal(state.hostChooser, undefined, '设了默认就不弹选择器');
  assert.equal(state.host?.hostId, undefined, 'h1 没连上（离线快照里没有 host 信息）');
  assert.equal(state.sessions[0]?.sessionId, 'from-a', '显示默认电脑自己的离线列表');
  assert.notEqual(state.connection.status, 'connected');
});

test('without a default, a single online computer is opened; several online ask the user', async () => {
  const oneOnline = storeHarness({ ...twoHosts(), offline: ['http://a:8790'] });
  assert.equal(await oneOnline.actions.restore(), true);
  assert.equal(oneOnline.store.getState().host?.hostId, 'h2');
  assert.equal(oneOnline.store.getState().hostChooser, undefined);

  const bothOnline = storeHarness(twoHosts());
  assert.equal(await bothOnline.actions.restore(), false);
  assert.deepEqual(bothOnline.store.getState().hostChooser?.map((item) => item.id), ['h1', 'h2']);
});

test('switching computers swaps the in-memory archive settings instead of mixing them', async () => {
  const h = storeHarness(twoHosts());
  assert.equal(await h.actions.restore(), false, '两台都在线、没默认 → 选择器');
  await h.actions.switchHost('h1');
  assert.equal(h.store.getState().archiveFollowAll, false, '默认不下载');
  await h.actions.setArchiveFollowAll(true);
  assert.equal(h.store.getState().archiveFollowAll, true);
  assert.equal(h.storage.get('dshremote_archive_follow_all_v2:h1'), '1');

  await h.actions.switchHost('h2');
  assert.equal(h.store.getState().archiveFollowAll, false, 'h2 默认仍是关（不能继承 h1）');
  assert.equal(h.storage.get('dshremote_archive_follow_all_v2:h2'), undefined);
  assert.deepEqual(h.store.getState().archives, {}, 'h2 看不到 h1 的档案');

  await h.actions.switchHost('h1');
  assert.equal(h.store.getState().archiveFollowAll, true, '切回 h1 设置还在');
});

test('switching back to an offline computer still shows its cached list and archives', async () => {
  const archiveLine = JSON.stringify(event(1)) + '\n';
  const seed = twoHosts({
    dshremote_default_host_v1: 'h1',
    'dshremote_archives_v2:h1': JSON.stringify({
      s1: {
        title: 'A 的已下载对话',
        projectId: null,
        mode: 'snapshot',
        savedAt: 1,
        lastSeq: 1,
        bytes: archiveLine.length,
        events: 1,
        firstSeq: 1,
        updatedAt: 1,
        truncated: false,
        file: 'archives/h1/s1.jsonl',
      },
    }),
  });
  const h = storeHarness({
    ...seed,
    sessionsByUrl: {
      'http://a:8790': [{ sessionId: 's1', title: 'A 的对话', cwd: 'D:/a', active: true, updatedAt: 10 }],
    },
  });
  h.fs.files.set('file:///document/archives/h1/s1.jsonl', archiveLine);

  assert.equal(await h.actions.restore(), true, '先正常连上 A');
  assert.equal(h.store.getState().sessions.length, 1);
  assert.equal(h.store.getState().archives.s1?.title, 'A 的已下载对话');

  // A 下线，切到同样不在线的 B，再切回 A。
  h.offline.add('http://a:8790');
  await h.actions.switchHost('h2');
  assert.equal(h.store.getState().sessions.length, 0);
  await h.actions.switchHost('h1');
  const state = h.store.getState();
  assert.notEqual(state.connection.status, 'connected', 'A 确实不在线');
  assert.equal(state.sessions[0]?.sessionId, 's1', '切回离线的 A 仍能看到上次的对话列表');
  assert.equal(state.archives.s1?.title, 'A 的已下载对话', '离线档案也还在内存里，不用等磁盘');
});

/* ------------------------------------- 2026-12-23：选中即固定、不横跳、数据不丢 */

test('a manually chosen computer stays pinned and is not replaced by the default one on retry', async () => {
  const h = storeHarness(twoHosts({ dshremote_default_host_v1: 'h1' }));
  assert.equal(await h.actions.restore(), true, '第一次按默认打开 h1');
  assert.equal(h.store.getState().hostScope, 'h1');
  await h.actions.switchHost('h2');
  assert.equal(h.store.getState().hostScope, 'h2');
  assert.equal(h.store.getState().host?.hostId, 'h2');
  assert.equal(h.storage.get('dshremote_active_host_v1'), 'h2', '手选后固定 h2');

  // 断线后自动重试 / 下次启动：仍然打开 h2，不跳回默认 h1。
  assert.equal(await h.actions.restore(), true);
  assert.equal(h.store.getState().hostScope, 'h2');
  assert.equal(h.store.getState().host?.hostId, 'h2');
});

test('a pinned computer that is offline is retried on itself, never flipped to the default', async () => {
  const seed = twoHosts({
    dshremote_default_host_v1: 'h1',
    dshremote_active_host_v1: 'h2',
    'dshremote_offline_v2:h2': JSON.stringify({
      savedAt: 5,
      hostKey: 'h2',
      sessions: [{ sessionId: 'b1', title: 'B 的离线列表', cwd: 'D:/b', active: true }],
    }),
  });
  const h = storeHarness({ ...seed, offline: ['http://b:8790'] });
  assert.equal(await h.actions.restore(), false, 'h2 不在线');
  let state = h.store.getState();
  assert.equal(state.hostScope, 'h2');
  assert.equal(state.sessions[0]?.sessionId, 'b1', '显示的是 h2 自己的离线快照');
  assert.equal(state.host?.hostId, undefined, '没有换成在线的 h1');

  // 网络抖动后重试：还停在 h2，不会在 h1 / h2 之间横跳。
  assert.equal(await h.actions.restore(), false);
  state = h.store.getState();
  assert.equal(state.hostScope, 'h2');
  assert.equal(state.sessions[0]?.sessionId, 'b1');
  assert.equal(h.storage.get('dshremote_active_host_v1'), 'h2');
});

test('resume never reuses the previous computer after a failed switch', async () => {
  const h = storeHarness({
    ...twoHosts({
      dshremote_default_host_v1: 'h1',
      'dshremote_offline_v2:h2': JSON.stringify({
        savedAt: 9,
        hostKey: 'h2',
        sessions: [{ sessionId: 'b-only', title: '只有 B 有', cwd: 'D:/b', active: true }],
      }),
    }),
    sessionsByUrl: {
      'http://a:8790': [{ sessionId: 'from-a', title: '只有 A 有', cwd: 'D:/a', active: true }],
    },
  });
  assert.equal(await h.actions.restore(), true);
  await h.actions.switchHost('h2');
  assert.equal(h.store.getState().host?.hostId, 'h2');

  // B 断线，重试失败后不能拿旧 client 当当前电脑，也不能把 A 的数据带过来。
  h.offline.add('http://b:8790');
  await h.actions.restore();
  assert.equal(h.store.getState().hostScope, 'h2');
  await h.actions.resume();
  const state = h.store.getState();
  assert.equal(state.hostScope, 'h2');
  assert.equal(state.sessions.some((row) => row.sessionId === 'from-a'), false);
  assert.equal(h.storage.get('dshremote_active_host_v1'), 'h2');
});

test('removing a pairing keeps its offline snapshot and archives inside the app', async () => {
  const archiveLine = JSON.stringify(event(1)) + '\n';
  const seed = twoHosts({
    dshremote_default_host_v1: 'h1',
    'dshremote_offline_v2:h1': JSON.stringify({
      savedAt: 1,
      hostKey: 'h1',
      sessions: [{ sessionId: 's1', title: 'A 的对话', cwd: 'D:/a', active: true }],
    }),
    'dshremote_archives_v2:h1': JSON.stringify({
      s1: {
        title: 'A 的对话', projectId: null, mode: 'snapshot', savedAt: 1, lastSeq: 1,
        bytes: archiveLine.length, events: 1, firstSeq: 1, updatedAt: 1, truncated: false,
        file: 'archives/h1/s1.jsonl',
      },
    }),
  });
  const h = storeHarness(seed);
  h.fs.files.set('file:///document/archives/h1/s1.jsonl', archiveLine);
  assert.equal(await h.actions.restore(), true);
  await h.actions.removeHost('h1');
  assert.ok(h.storage.get('dshremote_offline_v2:h1'), '离线快照留在 App 里');
  assert.ok(h.storage.get('dshremote_archives_v2:h1'), '离线档案索引留在 App 里');
  assert.ok(h.fs.files.has('file:///document/archives/h1/s1.jsonl'), '离线档案文件还在');
});

test('archive usage counts devices, conversations and bytes across computers', async () => {
  const storage = fakeStorage();
  const fs = fakeFileSystem();
  const load = sourceLoader({
    '@react-native-async-storage/async-storage': storage.module,
    'expo-file-system': fs.module,
  });
  const archives = load('archives');
  const format = load('archive-format');
  const make = (title, count) => ({
    sessionId: 's-' + title,
    title,
    items: format.toArchiveLines(Array.from({ length: count }, (_, index) => event(index + 1))),
  });
  await archives.writeArchiveSnapshot(make('a1', 1), 'h1');
  await archives.writeArchiveSnapshot(make('a2', 2), 'h1');
  await archives.writeArchiveSnapshot(make('b1', 1), 'h2');

  const usage = await archives.loadArchiveUsage(['h1', 'h2', 'h3']);
  assert.equal(usage.devices, 2, '只有 h1 / h2 有档案');
  assert.equal(usage.sessions, 3);
  assert.ok(usage.bytes > 0);
  assert.equal(usage.byHost.h1.sessions, 2);
  assert.equal(usage.byHost.h2.sessions, 1);
  assert.deepEqual((await archives.listArchiveScopes()).sort(), ['h1', 'h2']);
});

test('the download folder setting is separate per computer', async () => {
  const storage = fakeStorage();
  const fs = fakeFileSystem();
  const load = sourceLoader({
    '@react-native-async-storage/async-storage': storage.module,
    'expo-file-system': fs.module,
    'expo-sharing': { isAvailableAsync: async () => false, shareAsync: async () => undefined },
    'react-native': { Platform: { OS: 'android' } },
  });
  const downloads = load('downloads');
  const scope = load('host-scope');

  scope.setActiveHostKey('h1');
  await downloads.setDownloadDirectory('content://tree/a', 'A 目录');
  assert.equal((await downloads.getDownloadSettings()).directory?.name, 'A 目录');

  scope.setActiveHostKey('h2');
  assert.equal((await downloads.getDownloadSettings()).directory, undefined, 'h2 不能继承 h1 的下载位置');
  await downloads.setDownloadDirectory('content://tree/b', 'B 目录');
  assert.equal((await downloads.getDownloadSettings()).directory?.name, 'B 目录');

  scope.setActiveHostKey('h1');
  assert.equal((await downloads.getDownloadSettings()).directory?.name, 'A 目录', '切回 h1 还是自己的');
});

test('the archive storage limit is set and applied separately per computer', async () => {
  const h = storeHarness(twoHosts({ dshremote_default_host_v1: 'h1' }));
  assert.equal(await h.actions.restore(), true);
  assert.equal(h.store.getState().hostScope, 'h1');
  await h.actions.setArchiveLimit(500 * MB);
  assert.equal(h.storage.get('dshremote_archive_limit_v2:h1'), String(500 * MB));

  await h.actions.switchHost('h2');
  assert.equal(h.store.getState().hostScope, 'h2');
  const limits = h.load('archive-limit');
  assert.equal(await limits.loadArchiveTotalLimit('h2'), 200 * MB, 'h2 不继承 h1 的 500 MB');
  await h.actions.setArchiveLimit(1024 * MB);
  assert.equal(h.storage.get('dshremote_archive_limit_v2:h2'), String(1024 * MB));

  await h.actions.switchHost('h1');
  assert.equal(h.store.getState().hostScope, 'h1');
  assert.equal(await limits.loadArchiveTotalLimit('h1'), 500 * MB, '切回 h1 仍是自己的 500 MB');
});
