// Buffering proxies (a Cloudflare tunnel is one) deliver the event stream's
// headers but hold the body, so the session snapshot never arrives. The store
// must then fall back to the history tail instead of leaving the screen on its
// skeleton forever — and it must not pay for that request when the stream works.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from 'zustand/vanilla';
import { sourceLoader, stubExpoFileSystem } from './load-source.mjs';

// restore() races stored addresses through /v1/health on the global fetch; the
// addresses are literals a test must never dial.
globalThis.fetch = async (url) => ({ ok: String(url).includes('/v1/health'), status: 200 });

const record = (seq) => ({ type: 'event', event: { type: 'assistant/message', seq, data: { text: 'hi' } } });

function harness() {
  let token = 'saved-token';
  let meta = { baseUrl: 'http://localhost:18890', deviceId: 'phone', deviceName: '测试手机' };
  class FakeClient {
    static latest;
    constructor() {
      FakeClient.latest = this;
      this.handlers = new Map();
      this.historyCalls = [];
    }
    on(kind, callback) {
      const list = this.handlers.get(kind) ?? new Set();
      list.add(callback);
      this.handlers.set(kind, list);
      return () => list.delete(callback);
    }
    emit(kind, data) {
      for (const callback of this.handlers.get(kind) ?? []) callback(data);
    }
    async health() { return { protocol: 1 }; }
    async host() { return { name: 'fixture', hostId: 'host', capabilities: { e2e: true } }; }
    async listSessions() { return { items: [{ sessionId: 'a', cwd: 'D:/old', active: true }] }; }
    async models() { return {}; }
    async getSession() { return { header: { cwd: 'D:/old' }, state: { active: true, running: false } }; }
    async openSession() {}
    async closeSession() {}
    async answerApproval() { return { resolved: true }; }
    async answerQuestion() { return { resolved: true }; }
    async questions() { return { items: [] }; }
    async history(id) {
      this.historyCalls.push(id);
      return { records: [record(7)], hasMore: false };
    }
    connectEvents() {}
    disconnect() {}
  }
  const config = {
    loadToken: async () => token,
    clearToken: async () => { token = null; },
    saveToken: async (value) => { token = value; },
    loadHostToken: async () => null,
    saveHostToken: async () => {},
    clearHostToken: async () => {},
    loadConnectionMeta: async () => meta,
    clearConnectionMeta: async () => { meta = null; },
    saveConnectionMeta: async (value) => { meta = value; },
    loadDeviceId: async () => null,
    saveDeviceId: async () => {},
    defaultDeviceName: () => '测试手机',
    appVersion: () => 'test',
    platformName: () => 'android',
    getClientTimeZone: () => 'UTC',
  };
  const storage = new Map();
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
  return { store, actions: store.getState().actions, FakeClient };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a snapshot the stream never delivers is replaced by the history tail', async () => {
  const h = harness();
  await h.actions.restore();
  await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  assert.equal(h.store.getState().current.loading, true, 'still waiting for the snapshot');
  assert.equal(client.historyCalls.length, 0, 'the grace period comes first');

  await sleep(1500);
  const state = h.store.getState();
  assert.equal(state.current.loading, false, 'the screen must stop spinning');
  assert.equal(state.current.events.length, 1);
  assert.equal(state.current.events[0].seq, 7);
  assert.equal(client.historyCalls.length, 1);
});

test('a working stream does not pay for a fallback request', async () => {
  const h = harness();
  await h.actions.restore();
  await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('snapshot', { sessionId: 'a', records: [record(11)], cursor: 11, hasMore: false });
  assert.equal(h.store.getState().current.loading, false);

  await sleep(1500);
  assert.equal(client.historyCalls.length, 0);
  assert.equal(h.store.getState().current.events[0].seq, 11);
});
