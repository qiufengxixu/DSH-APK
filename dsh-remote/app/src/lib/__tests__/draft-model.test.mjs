/**
 * 新对话（还没有 sessionId）里选模型：先记住，会话建好、或在已有会话里才写给宿主。
 *
 * 用户 2026-12-06 反馈：新对话只能选默认模型，非新对话可以改。
 * 根因是 store.selectModel 在没有 sessionId 时直接 return。
 *
 * Run: node --test src/lib/__tests__/draft-model.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from 'zustand/vanilla';

import { sourceLoader, stubExpoFileSystem } from './load-source.mjs';

globalThis.fetch = async (url) => ({ ok: String(url).includes('/v1/health'), status: 200 });

const SELECTION = { provider: 'deepseek', model: 'deepseek-v3', reasoningEffort: 'high' };

function harness() {
  class FakeClient {
    static latest;
    constructor() {
      FakeClient.latest = this;
      this.modelCalls = [];
    }
    on() { return () => {}; }
    async health() { return { protocol: 1 }; }
    async host() { return { name: 'fixture', hostId: 'host', capabilities: { e2e: true } }; }
    async listSessions() { return { items: [] }; }
    async models() { return { providers: [] }; }
    async getSession() { return { header: {}, state: { active: true, running: false } }; }
    async openSession() {}
    async closeSession() {}
    async history() { return { records: [], hasMore: false }; }
    async selectModel(id, selection) {
      this.modelCalls.push([id, selection]);
      return { selected: selection };
    }
    connectEvents() {}
    disconnect() {}
  }
  const config = {
    loadToken: async () => 'token',
    clearToken: async () => {},
    saveToken: async () => {},
    loadHostToken: async () => null,
    saveHostToken: async () => {},
    clearHostToken: async () => {},
    loadConnectionMeta: async () => ({ baseUrl: 'http://localhost:18890', deviceId: 'phone', deviceName: 'phone' }),
    clearConnectionMeta: async () => {},
    saveConnectionMeta: async () => {},
    loadDeviceId: async () => null,
    saveDeviceId: async () => {},
    defaultDeviceName: () => 'phone',
    appVersion: () => 'test',
    platformName: () => 'android',
    getClientTimeZone: () => 'UTC',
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
    'expo-file-system': stubExpoFileSystem(),
    zustand: { create: () => (init) => createStore(init) },
  })('store');
  return { store: useRemoteStore, actions: useRemoteStore.getState().actions, FakeClient };
}

test('a new conversation keeps the picked model instead of dropping it', async () => {
  const { store, actions, FakeClient } = harness();
  assert.equal(store.getState().current.sessionId, undefined, '新对话没有 sessionId');
  await actions.selectModel(SELECTION);
  assert.deepEqual(store.getState().draftModel, SELECTION, '选择被记住');
  assert.equal(FakeClient.latest?.modelCalls.length ?? 0, 0, '没有会话时不打宿主');
});

test('with an open session the choice goes to the host and lands in current.model', async () => {
  const { store, actions, FakeClient } = harness();
  await actions.restore();
  store.setState((state) => ({ current: { ...state.current, sessionId: 'session-1' } }));
  await actions.selectModel(SELECTION);
  assert.equal(FakeClient.latest.modelCalls.length, 1);
  assert.deepEqual(FakeClient.latest.modelCalls[0], ['session-1', SELECTION]);
  assert.deepEqual(store.getState().current.model, SELECTION);
});

test('the draft choice does not leak into an open session’s model', async () => {
  const { store, actions } = harness();
  await actions.selectModel(SELECTION);
  store.setState((state) => ({ current: { ...state.current, sessionId: 'session-2' } }));
  // 打开会话后 current.model 由宿主给（这里是 undefined），draftModel 仍在但不覆盖它。
  assert.equal(store.getState().current.model, undefined);
  assert.deepEqual(store.getState().draftModel, SELECTION);
});
