import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from 'zustand/vanilla';
import { sourceLoader, stubExpoFileSystem } from './load-source.mjs';

// /v1/health 探活走全局 fetch（地址是测试里的字面量，不该真的拨号）。
globalThis.fetch = async (url) => ({ ok: String(url).includes('/v1/health'), status: 200 });

function harness(options = {}) {
  const storage = new Map(options.storage ?? []);
  const tokens = new Map(options.tokens ?? []);
  let meta = options.meta ?? null;
  let token = options.token ?? null;
  const hostsByUrl = options.hostsByUrl ?? {
    'http://a:8790': { hostId: 'h1', name: '电脑 A' },
    'http://b:8790': { hostId: 'h2', name: '电脑 B' },
    'http://c:8790': { hostId: 'h3', name: '新电脑' },
  };
  class FakeClient {
    static latest;
    static pairResult = { token: 'paired-token', deviceId: 'phone', protocol: 1, host: { id: 'h3', name: '新电脑' } };
    static pairError = null;
    constructor(opts = {}) {
      this.baseUrl = opts.baseUrl;
      this.token = opts.token;
      this.handlers = new Map();
      FakeClient.latest = this;
    }
    static async pair(baseUrl, code, deviceName, options) {
      FakeClient.pairOptions = options;
      if (FakeClient.pairError) throw FakeClient.pairError;
      options?.onProgress?.({ phase: 'waiting-approval', verificationCode: '123456', requestId: 'req-test' });
      return FakeClient.pairResult;
    }
    on(kind, callback) {
      const list = this.handlers.get(kind) ?? new Set();
      list.add(callback);
      this.handlers.set(kind, list);
      return () => list.delete(callback);
    }
    async health() {
      return { protocol: 1, hostId: hostsByUrl[this.baseUrl]?.hostId };
    }
    async host() {
      const entry = hostsByUrl[this.baseUrl];
      return { hostId: entry?.hostId, name: entry?.name, protocol: 1, capabilities: { e2e: true } };
    }
    async listSessions() { return { items: [] }; }
    async closeSession() {}
    connectEvents() {}
    disconnect() {}
  }
  const config = {
    loadToken: async () => token,
    saveToken: async (value) => { token = value; },
    clearToken: async () => { token = null; },
    loadHostToken: async (id) => tokens.get(id) ?? null,
    saveHostToken: async (id, value) => { tokens.set(id, value); },
    clearHostToken: async (id) => { tokens.delete(id); },
    loadConnectionMeta: async () => meta,
    saveConnectionMeta: async (value) => { meta = value; },
    clearConnectionMeta: async () => { meta = null; },
    loadDeviceId: async () => null,
    saveDeviceId: async () => {},
    defaultDeviceName: () => '手机',
    appVersion: () => 'test',
    platformName: () => 'android',
    getClientTimeZone: () => 'UTC',
  };
  const { useRemoteStore: store } = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => storage.get(key) ?? null,
      setItem: async (key, value) => { storage.set(key, value); },
      removeItem: async (key) => { storage.delete(key); },
    },
    './client': { RemoteClient: FakeClient },
    './config': config,
    'expo-file-system': stubExpoFileSystem(),
    zustand: { create: () => (init) => createStore(init) },
  })('store');
  return { store, actions: store.getState().actions, FakeClient, storage, tokens, meta: () => meta };
}

const record = (hostId, name, baseUrl) => ({
  id: hostId,
  hostId,
  name,
  baseUrl,
  origins: [baseUrl],
  deviceId: 'phone',
  deviceName: '手机',
});

function seed(two = true) {
  const records = [record('h1', '电脑 A', 'http://a:8790')];
  if (two) records.push(record('h2', '电脑 B', 'http://b:8790'));
  return {
    storage: [['dshremote_hosts_v1', JSON.stringify(records)]],
    tokens: [['h1', 'token-a'], ['h2', 'token-b']],
  };
}

test('two online computers without a default ask the user to choose', async () => {
  const h = harness(seed());
  assert.equal(await h.actions.restore(), false);
  const state = h.store.getState();
  assert.equal(state.connection.status, 'idle');
  assert.deepEqual(state.hostChooser?.map((item) => item.id), ['h1', 'h2']);
  assert.deepEqual(state.hostChooser?.map((item) => item.online), [true, true]);
  assert.equal(state.hosts.length, 2);
});

test('a default computer connects directly even when several are online', async () => {
  const h = harness({ ...seed(), storage: [...seed().storage, ['dshremote_default_host_v1', 'h2']] });
  assert.equal(await h.actions.restore(), true);
  const state = h.store.getState();
  assert.equal(state.hostChooser, undefined);
  assert.equal(state.connection.status, 'connected');
  assert.equal(state.host?.hostId, 'h2');
  assert.equal(state.hosts.find((item) => item.isActive)?.id, 'h2');
  assert.equal(state.hosts.find((item) => item.isDefault)?.id, 'h2');
});

test('choosing a computer switches the link and clears the chooser', async () => {
  const h = harness(seed());
  await h.actions.restore();
  await h.actions.switchHost('h1');
  let state = h.store.getState();
  assert.equal(state.hostChooser, undefined);
  assert.equal(state.host?.hostId, 'h1');
  assert.equal(state.hosts.find((item) => item.isActive)?.id, 'h1');
  assert.equal(state.connection.baseUrl, 'http://a:8790');
  await h.actions.switchHost('h2');
  state = h.store.getState();
  assert.equal(state.host?.hostId, 'h2');
  assert.equal(state.hosts.find((item) => item.isActive)?.id, 'h2');
});

test('renaming a computer is local, persistent and keeps the computer name', async () => {
  const h = harness(seed());
  await h.actions.restore();
  await h.actions.switchHost('h1');
  await h.actions.renameHost('h1', '书房');
  let row = h.store.getState().hosts.find((item) => item.id === 'h1');
  assert.equal(row?.alias, '书房');
  assert.equal(row?.name, '电脑 A');
  const stored = JSON.parse(h.storage.get('dshremote_hosts_v1'));
  assert.equal(stored.find((item) => item.id === 'h1').alias, '书房');
  // 清空别名 = 恢复电脑自己的名字。
  await h.actions.renameHost('h1', null);
  row = h.store.getState().hosts.find((item) => item.id === 'h1');
  assert.equal(row?.alias, undefined);
  assert.equal(row?.name, '电脑 A');
});

test('setting a default persists and clears the choice', async () => {
  const h = harness(seed());
  await h.actions.restore();
  await h.actions.setDefaultHost('h1');
  assert.equal(h.store.getState().hosts.find((item) => item.isDefault)?.id, 'h1');
  assert.equal(h.storage.get('dshremote_default_host_v1'), 'h1');
  await h.actions.setDefaultHost(null);
  assert.equal(h.store.getState().hosts.some((item) => item.isDefault), false);
  assert.equal(h.storage.get('dshremote_default_host_v1'), undefined);
});

test('removing the active computer forgets its token and switches to the other', async () => {
  const h = harness(seed());
  await h.actions.restore();
  await h.actions.switchHost('h1');
  await h.actions.removeHost('h1');
  const state = h.store.getState();
  assert.deepEqual(state.hosts.map((item) => item.id), ['h2']);
  assert.equal(h.tokens.has('h1'), false);
  assert.equal(state.host?.hostId, 'h2');
});

test('pairing a second computer adds it to the registry and keeps the first', async () => {
  const h = harness(seed());
  await h.actions.restore();
  await h.actions.switchHost('h1');
  await h.actions.connect({ baseUrl: 'http://c:8790', code: '123456' });
  const state = h.store.getState();
  assert.deepEqual(state.hosts.map((item) => item.id).sort(), ['h1', 'h2', 'h3']);
  assert.equal(state.hosts.find((item) => item.isActive)?.id, 'h3');
  assert.equal(h.tokens.get('h3'), 'paired-token');
  assert.equal(state.host?.hostId, 'h3');
  // 第一台的令牌没被覆盖/清掉。
  assert.equal(h.tokens.get('h1'), 'token-a');
});

test('a failed add keeps the current connection alive', async () => {
  const h = harness(seed());
  await h.actions.restore();
  await h.actions.switchHost('h1');
  h.FakeClient.pairError = new Error('配对码不对');
  await assert.rejects(h.actions.connect({ baseUrl: 'http://c:8790', code: '000000' }));
  const state = h.store.getState();
  assert.equal(state.connection.status, 'connected');
  assert.equal(state.host?.hostId, 'h1');
  assert.equal(state.hosts.find((item) => item.isActive)?.id, 'h1');
  assert.deepEqual(state.hosts.map((item) => item.id).sort(), ['h1', 'h2']);
  h.FakeClient.pairError = null;
});

test('a migrated legacy pairing is written into the registry once', async () => {
  const h = harness({
    meta: { baseUrl: 'http://a:8790', deviceId: 'phone', deviceName: '手机', hostId: 'h1', hostName: '电脑 A' },
    token: 'legacy-token',
  });
  assert.equal(await h.actions.restore(), true);
  const state = h.store.getState();
  assert.deepEqual(state.hosts.map((item) => item.id), ['h1']);
  assert.equal(state.hosts[0].name, '电脑 A');
  assert.equal(h.tokens.get('h1'), 'legacy-token');
});

test('connect forwards the pairing progress callback under the name RemoteClient.pair reads', async () => {
  const h = harness(seed());
  const seen = [];
  await h.actions.connect({
    baseUrl: 'http://c:8790',
    code: '123456',
    onPairProgress: (progress) => seen.push(progress),
  });
  assert.equal(typeof h.FakeClient.pairOptions?.onProgress, 'function');
  assert.equal(h.FakeClient.pairOptions?.onPairProgress, undefined);
  assert.deepEqual(seen.map((entry) => entry.phase), ['waiting-approval']);
  assert.equal(seen[0].verificationCode, '123456');
});
