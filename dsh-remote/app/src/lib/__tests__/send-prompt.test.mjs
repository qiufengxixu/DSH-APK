import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from 'zustand/vanilla';
import { sourceLoader, stubExpoFileSystem } from './load-source.mjs';

const { ApiError } = sourceLoader()('errors');

/**
 * A store wired to a fake host. `running` is what GET /v1/sessions/:id reports,
 * so the open session starts in the state a real running turn would produce.
 */
function harness({ running = false } = {}) {
  class FakeClient {
    static latest;
    constructor() {
      FakeClient.latest = this;
      this.prompts = [];
      this.promptError = null;
      this.queueReads = 0;
      this.queue = [];
      this.steerError = null;
      this.steerResult = null;
      this.steers = [];
    }
    on() { return () => {}; }
    async health() { return { protocol: 1 }; }
    async host() { return { name: 'fixture', hostId: 'host', capabilities: { e2e: true } }; }
    async listSessions() { return { items: [] }; }
    async models() { return {}; }
    async getSession() { return { header: {}, state: { running, active: true } }; }
    async openSession() {}
    async closeSession() {}
    async questions() { return { items: [] }; }
    async prompt(sessionId, body) {
      this.prompts.push({ sessionId, body });
      if (this.promptError) throw this.promptError;
      return { accepted: true };
    }
    async getQueue() { this.queueReads += 1; return { queue: this.queue }; }
    async updateQueue(sessionId, itemId, action) {
      this.steers.push({ sessionId, itemId, action });
      if (this.steerError) throw this.steerError;
      // A real host may keep the row and flip it to `next-step` instead of
      // dropping it; `steerResult` reproduces that shape.
      if (this.steerResult) {
        this.queue = this.steerResult;
        return { queue: this.queue };
      }
      this.queue = this.queue.filter((item) => item.itemId !== itemId);
      return { queue: this.queue };
    }
    connectEvents() {}
    disconnect() {}
  }
  const config = {
    loadToken: async () => 'token', clearToken: async () => {}, saveToken: async () => {},
    loadHostToken: async () => null, saveHostToken: async () => {}, clearHostToken: async () => {},
    loadConnectionMeta: async () => ({ baseUrl: 'http://localhost:18890', deviceId: 'phone', deviceName: '手机' }),
    clearConnectionMeta: async () => {}, saveConnectionMeta: async () => {},
    loadDeviceId: async () => null, saveDeviceId: async () => {},
    defaultDeviceName: () => '手机', appVersion: () => 'test', platformName: () => 'android',
    getClientTimeZone: () => 'UTC',
  };
  const storage = new Map();
  const { useRemoteStore: store } = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => storage.get(key) ?? null,
      setItem: async (key, value) => { storage.set(key, value); },
      removeItem: async (key) => { storage.delete(key); },
    },
    './client': { RemoteClient: FakeClient }, './config': config,
    'expo-file-system': stubExpoFileSystem(),
    zustand: { create: () => (init) => createStore(init) },
  })('store');
  return { store, actions: store.getState().actions, FakeClient };
}

async function openSession(options) {
  const h = harness(options);
  await h.actions.restore();
  await h.actions.openSession('a');
  assert.equal(h.store.getState().current.running, options?.running === true);
  return h;
}

test('a queue send during a running turn posts the prompt and adds no bubble', async () => {
  const h = await openSession({ running: true });
  await h.actions.sendPrompt('再做一件事', { mode: 'queue' });
  const client = h.FakeClient.latest;
  assert.equal(client.prompts.length, 1, 'the prompt is still posted');
  assert.equal(client.prompts[0].body.mode, 'queue');
  assert.equal(client.prompts[0].body.content[0].text, '再做一件事');
  assert.deepEqual(h.store.getState().current.pendingUser, [], 'the 「排队中」 strip is the confirmation');
  assert.equal(h.store.getState().current.error, undefined);
});

test('a steer send during a running turn keeps the optimistic bubble', async () => {
  const h = await openSession({ running: true });
  await h.actions.sendPrompt('插一句', { mode: 'steer' });
  const client = h.FakeClient.latest;
  const pending = h.store.getState().current.pendingUser;
  assert.equal(client.prompts[0].body.mode, 'steer');
  assert.equal(pending.length, 1, 'steering still needs the sending/failed affordance');
  assert.equal(pending[0].text, '插一句');
  assert.equal(pending[0].status, 'sending');
  assert.equal(pending[0].requestId, client.prompts[0].body.requestId);
});

test('an idle send with the default mode keeps the optimistic bubble', async () => {
  const h = await openSession({ running: false });
  await h.actions.sendPrompt('开始吧');
  const client = h.FakeClient.latest;
  const pending = h.store.getState().current.pendingUser;
  assert.equal(client.prompts[0].body.mode, 'queue', 'the default mode is unchanged');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].text, '开始吧');
  assert.equal(pending[0].status, 'sending');
});

test('a failed queue send during a running turn surfaces the error and leaves no bubble', async () => {
  const h = await openSession({ running: true });
  h.FakeClient.latest.promptError = new ApiError(0, 'network');
  await h.actions.sendPrompt('不能丢', { mode: 'queue' });
  const current = h.store.getState().current;
  assert.equal(current.pendingUser.length, 0, 'no failed bubble is stranded for a queued send');
  assert.match(current.error, /无法连接 Host/, 'the red toast is the only feedback, so it must appear');
});

test('a failed idle send still flips its bubble to the retry state', async () => {
  const h = await openSession({ running: false });
  h.FakeClient.latest.promptError = new ApiError(500, 'internal', '入队失败');
  await h.actions.sendPrompt('重试我');
  const current = h.store.getState().current;
  assert.equal(current.pendingUser.length, 1);
  assert.equal(current.pendingUser[0].status, 'failed');
  assert.match(current.error, /入队失败/);
});

test('a steer refused while the turn closes keeps the message queued and stays calm', async () => {
  const h = await openSession({ running: true });
  const client = h.FakeClient.latest;
  client.queue = [{ itemId: 'q1', text: '等等我', createdAt: 1 }];
  await h.actions.refreshQueue();
  assert.equal(h.store.getState().current.queue.length, 1);

  // Exactly what DSH returns when the queued item targets the next turn or the
  // turn has already ended (`session/steer-unavailable`).
  client.steerError = new ApiError(400, 'invalid-argument', '当前这一轮已经不能插话了');
  await h.actions.steerQueued('q1');

  const current = h.store.getState().current;
  assert.equal(client.steers.length, 1);
  assert.equal(current.queue.length, 1, 'the message keeps its place in the queue');
  assert.equal(current.error, undefined, 'a timing condition must not look like a failure');
  assert.match(current.notice ?? '', /留在排队中/);
});

test('a steer that the host actually took resyncs the strip and says so', async () => {
  const h = await openSession({ running: true });
  const client = h.FakeClient.latest;
  client.queue = [{ itemId: 'q1', text: '等等我', createdAt: 1 }];
  await h.actions.refreshQueue();
  // The host rejected the explicit steer because the item was already folded
  // into the running turn: the queue no longer holds it.
  client.steerError = new ApiError(400, 'invalid-argument', '当前这一轮已经不能插话了');
  client.queue = [];
  await h.actions.steerQueued('q1');

  const current = h.store.getState().current;
  assert.equal(current.queue.length, 0, 'the row leaves the strip');
  assert.equal(current.error, undefined);
  assert.match(current.notice ?? '', /已并入当前这一轮/);
});

test('an item bound for the next step is reported as such, not as a failure', async () => {
  const h = await openSession({ running: true });
  const client = h.FakeClient.latest;
  client.queue = [{ itemId: 'q1', text: '等等我', createdAt: 1, target: 'next-step' }];
  await h.actions.refreshQueue();
  client.steerError = new ApiError(400, 'invalid-argument', '当前这一轮已经不能插话了');
  await h.actions.steerQueued('q1');

  const current = h.store.getState().current;
  assert.equal(current.queue.length, 1);
  assert.equal(current.error, undefined);
  assert.match(current.notice ?? '', /下一步/);
});

test('a steer the host accepted reports the message is in the running turn', async () => {
  const h = await openSession({ running: true });
  const client = h.FakeClient.latest;
  client.queue = [{ itemId: 'q1', text: '等等我', createdAt: 1 }];
  await h.actions.refreshQueue();

  await h.actions.steerQueued('q1');

  const current = h.store.getState().current;
  assert.equal(current.queue.length, 0, 'the row leaves the strip');
  assert.equal(current.error, undefined);
  assert.match(current.notice ?? '', /已插入当前这一轮/);
});

test('a steer the host keeps for the next step marks the row instead of hiding it', async () => {
  const h = await openSession({ running: true });
  const client = h.FakeClient.latest;
  client.queue = [{ itemId: 'q1', text: '等等我', createdAt: 1 }];
  await h.actions.refreshQueue();
  // DSH keeps the row and retargets it: it will be injected at the next step.
  client.steerResult = [{ itemId: 'q1', target: 'next-turn', text: '等等我', images: 0, time: 1 }];

  await h.actions.steerQueued('q1');

  const current = h.store.getState().current;
  assert.equal(current.queue.length, 1, 'the row stays, but changed state');
  assert.equal(current.queue[0].target, 'next-step', 'an accepted steer reads as 待插入');
  assert.equal(current.error, undefined);
  assert.match(current.notice ?? '', /下一步就插入/);
});

test('a genuine steer rejection still surfaces as an error', async () => {
  const h = await openSession({ running: true });
  const client = h.FakeClient.latest;
  client.queue = [{ itemId: 'q1', text: '等等我', createdAt: 1 }];
  await h.actions.refreshQueue();
  client.steerError = new ApiError(400, 'invalid-argument', 'action must be "steer" or "remove"');
  await h.actions.steerQueued('q1');
  const current = h.store.getState().current;
  assert.equal(current.queue.length, 1);
  assert.match(current.error, /请求参数不合法/);
});
