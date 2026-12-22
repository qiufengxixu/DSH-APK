import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { createStore } from 'zustand/vanilla';
import { sourceLoader, stubExpoFileSystem } from './load-source.mjs';
import { wrapE2E } from './e2e-host.mjs';

const load = sourceLoader();
const { RemoteClient } = load('client');
const { SseConnection } = load('sse');
const { ApiError } = load('errors');
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const event = (seq, type = 'assistant/message', data = {}) => ({ type, seq, data });
const records = (...seqs) => seqs.map((seq) => ({ type: 'event', event: event(seq) }));

// connect/restore race the stored addresses through /v1/health on the global
// fetch. The addresses here are literals (100.64.0.1, 192.168.1.1) that a test
// must never dial, so every probe gets a fixed answer instead of a socket.
globalThis.fetch = async (url) => ({ ok: String(url).includes('/v1/health'), status: 200 });


function harness(options = {}) {
  let token = 'saved-token';
  let meta = options.meta ?? { baseUrl: 'http://localhost:18890', deviceId: 'phone', deviceName: '测试手机' };
  class FakeClient {
    static latest;
    static healthError;
    constructor() { FakeClient.latest = this; this.handlers = new Map(); this.closed = []; this.opened = []; }
    on(kind, callback) { const list = this.handlers.get(kind) ?? new Set(); list.add(callback); this.handlers.set(kind, list); return () => list.delete(callback); }
    emit(kind, data) { for (const callback of this.handlers.get(kind) ?? []) callback(data); }
    async health() { if (FakeClient.healthError) throw FakeClient.healthError; return { protocol: 1 }; }
    async host() { return { name: 'fixture', hostId: 'host', capabilities: { e2e: true } }; }
    async listSessions() { return { items: [{ sessionId: 'a', cwd: 'D:/old', active: true }, { sessionId: 'b', cwd: 'D:/other' }] }; }
    async models() { return {}; }
    async getSession() { return { header: { cwd: 'D:/old' }, state: { active: false, running: false } }; }
    async openSession(id, options) { this.opened.push(id); this.openedWith = options; }
    async closeSession(id) { this.closed.push(id); }
    async answerApproval() { return { resolved: true }; }
    async answerQuestion() { return { resolved: true }; }
    async questions() { return { items: [] }; }
    async history() { return { records: [], hasMore: false }; }
    connectEvents() {}
    disconnect() { this.disconnected = true; }
  }
  const config = {
    loadToken: async () => token, clearToken: async () => { token = null; }, saveToken: async (value) => { token = value; },
    loadHostToken: async () => null, saveHostToken: async () => {}, clearHostToken: async () => {},
    loadConnectionMeta: async () => meta, clearConnectionMeta: async () => { meta = null; }, saveConnectionMeta: async (value) => { meta = value; },
    loadDeviceId: async () => null, saveDeviceId: async () => {},
    defaultDeviceName: () => '测试手机', appVersion: () => 'test', platformName: () => 'android', getClientTimeZone: () => 'UTC',
  };
  const storage = new Map();
  const { useRemoteStore: store, getActiveToken } = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => storage.get(key) ?? null,
      setItem: async (key, value) => { storage.set(key, value); },
      removeItem: async (key) => { storage.delete(key); },
    },
    './client': { RemoteClient: FakeClient }, './config': config,
    'expo-file-system': options.fileSystem ?? stubExpoFileSystem(),
    zustand: { create: () => (init) => createStore(init) },
  })('store');
  return { store, actions: store.getState().actions, FakeClient, token: () => token, getActiveToken, storage };
}

test('HTTP deadline covers a stalled response body for REST and pairing', async () => {
  let aborted = 0;
  const fetchImpl = async (_url, options) => {
    options.signal.addEventListener('abort', () => aborted++);
    return { ok: true, status: 200, text: () => new Promise(() => {}) };
  };
  const client = new RemoteClient({ baseUrl: 'http://localhost', token: 'device-token', deviceId: 'device-1', fetchImpl: wrapE2E(fetchImpl), timeoutMs: 20, retryDelayMs: 1 });
  await assert.rejects(client.health(), (error) => error.code === 'timeout');
  await assert.rejects(RemoteClient.pair('http://localhost', '123456', 'phone', { fetchImpl, timeoutMs: 20 }), (error) => error.code === 'timeout');
  // health is a GET, so it is tried twice; pairing is never retried.
  assert.equal(aborted, 3);
});

test('HTTP auth rejection is announced before a stalled error body', async () => {
  const client = new RemoteClient({ baseUrl: 'http://localhost', token: 'device-token', deviceId: 'device-1', timeoutMs: 20,
    fetchImpl: async () => ({ status: 401, ok: false, text: async () => '' }) });
  let unauthorized = 0;
  client.on('unauthorized', () => unauthorized++);
  await assert.rejects(client.host(), (error) => error.code === 'unauthorized' && error.status === 401);
  assert.equal(unauthorized, 1);
});

test('SSE jitter never exceeds the configured maximum', () => {
  const delays = [];
  const connection = new SseConnection({ url: 'http://localhost', onMessage() {}, randomFn: () => 1,
    setTimeoutFn: (_callback, delay) => { delays.push(delay); return 1; }, clearTimeoutFn() {} });
  for (let i = 0; i < 15; i++) connection.scheduleReconnect();
  assert.equal(Math.max(...delays), 30000);
  assert.equal(delays[0], 1200);
  connection.close();
});

test('SSE can consume a streaming fetch body without accumulating text', async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: one\n\ndata: ta'));
      controller.enqueue(encoder.encode('il\n\n'));
      controller.close();
    },
  });
  const got = [];
  let opened = 0;
  const connection = new SseConnection({
    url: 'http://localhost/v1/events',
    onMessage: (message) => got.push(message.data),
    onOpen: () => { opened += 1; },
    fetchImpl: async () => new Response(body, { status: 200 }),
  });
  connection.open();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(got, ['one', 'tail']);
  assert.equal(opened, 1);
  connection.close();
});

const stalled = () => ({ ok: true, status: 200, text: () => new Promise(() => {}) });
const json = (value) => ({ ok: true, status: 200, text: async () => JSON.stringify(value) });

test('one timeout is retried silently and never surfaces', async () => {
  let calls = 0;
  const client = new RemoteClient({ baseUrl: 'http://localhost', token: 'device-token', deviceId: 'device-1', timeoutMs: 10, retryDelayMs: 1, fetchImpl: wrapE2E(async () => {
    calls += 1;
    return calls === 1 ? stalled() : json({ name: 'fixture', hostId: 'h' });
  }) });
  const host = await client.host();
  assert.equal(host.name, 'fixture');
  assert.equal(calls, 2, 'exactly one retry');
});

test('a second timeout surfaces the error', async () => {
  let calls = 0;
  const client = new RemoteClient({ baseUrl: 'http://localhost', token: 'device-token', deviceId: 'device-1', timeoutMs: 10, retryDelayMs: 1, fetchImpl: wrapE2E(async () => {
    calls += 1;
    return stalled();
  }) });
  await assert.rejects(client.host(), (error) => error.code === 'timeout');
  assert.equal(calls, 2);
});

test('a 401 is never retried', async () => {
  let calls = 0;
  const client = new RemoteClient({ baseUrl: 'http://localhost', token: 'device-token', deviceId: 'device-1', retryDelayMs: 1, fetchImpl: wrapE2E(async () => {
    calls += 1;
    return { ok: false, status: 401, text: async () => '' };
  }) });
  await assert.rejects(client.host(), (error) => error.status === 401);
  assert.equal(calls, 1);
});

test('an HTTP 5xx with a body is never retried', async () => {
  let calls = 0;
  const client = new RemoteClient({ baseUrl: 'http://localhost', token: 'device-token', deviceId: 'device-1', retryDelayMs: 1, fetchImpl: wrapE2E(async () => {
    calls += 1;
    return { ok: false, status: 500, text: async () => JSON.stringify({ error: { code: 'internal', message: 'boom' } }) };
  }) });
  await assert.rejects(client.host(), (error) => error.status === 500 && error.code === 'internal');
  assert.equal(calls, 1);
});

test('a prompt is never retried', async () => {
  let calls = 0;
  const client = new RemoteClient({ baseUrl: 'http://localhost', token: 'device-token', deviceId: 'device-1', timeoutMs: 10, retryDelayMs: 1, fetchImpl: wrapE2E(async () => {
    calls += 1;
    return stalled();
  }) });
  await assert.rejects(
    client.prompt('a', { requestId: 'r1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] }),
    (error) => error.code === 'timeout',
  );
  assert.equal(calls, 1);
});

test('the idempotent session open may be retried', async () => {
  let calls = 0;
  const client = new RemoteClient({ baseUrl: 'http://localhost', token: 'device-token', deviceId: 'device-1', timeoutMs: 10, retryDelayMs: 1, fetchImpl: wrapE2E(async () => {
    calls += 1;
    return calls === 1 ? stalled() : json({ subscriptionId: 's1' });
  }) });
  const result = await client.openSession('a');
  assert.equal(result.subscriptionId, 's1');
  assert.equal(calls, 2);
});

test('client forwards subscription closure with its session identity', () => {
  const client = new RemoteClient({ baseUrl: 'http://localhost' });
  let closed;
  client.on('subscriptionClosed', (payload) => { closed = payload; });
  client.dispatchSseMessage({ event: 'subscription.closed', data: JSON.stringify({ sessionId: 'a', subscriptionId: 'sub-a', reason: 'stream-error' }) });
  assert.equal(closed.sessionId, 'a');
  assert.equal(closed.reason, 'stream-error');
});

test('client forwards question batches (request plus the created alias) and resolutions', () => {
  const client = new RemoteClient({ baseUrl: 'http://localhost' });
  const seen = [];
  const resolved = [];
  client.on('question', (batch) => seen.push(batch.id));
  client.on('questionResolved', (payload) => resolved.push(payload));
  const batch = { id: 'qst_1', sessionId: 'a', questions: [{ id: 'q1', question: '继续吗？' }] };
  client.dispatchSseMessage({ event: 'question.request', data: JSON.stringify(batch) });
  client.dispatchSseMessage({ event: 'question.created', data: JSON.stringify({ ...batch, id: 'qst_2' }) });
  client.dispatchSseMessage({ event: 'question.request', data: JSON.stringify({ id: 'qst_empty', questions: [] }) });
  client.dispatchSseMessage({ event: 'question.resolved', data: JSON.stringify({ id: 'qst_1', outcome: 'declined' }) });
  assert.deepEqual(seen, ['qst_1', 'qst_2']);
  assert.deepEqual(resolved, [{ id: 'qst_1', outcome: 'declined' }]);
});

test('question REST methods speak the documented URLs and bodies', async () => {
  const calls = [];
  const client = new RemoteClient({ baseUrl: 'http://localhost:8790', token: 'device-token', deviceId: 'device-1', fetchImpl: wrapE2E(async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/v1/questions') ? { items: [] } : { resolved: true, outcome: 'answered' }) };
  }) });
  assert.deepEqual(await client.questions(), { items: [] });
  const submission = { answers: [{ questionId: 'q1', selected: ['Cloudflare'], custom: '免注册' }] };
  assert.deepEqual(await client.answerQuestion('qst_1', submission), { resolved: true, outcome: 'answered' });
  assert.deepEqual(await client.answerQuestion('qst_2', { declined: true }), { resolved: true, outcome: 'answered' });
  assert.deepEqual(calls, [
    { url: 'http://localhost:8790/v1/questions', method: 'GET', body: undefined },
    { url: 'http://localhost:8790/v1/questions/qst_1', method: 'POST', body: submission },
    { url: 'http://localhost:8790/v1/questions/qst_2', method: 'POST', body: { declined: true } },
  ]);
});

test('restore clears an invalid token and requests pairing', async () => {
  const h = harness();
  h.FakeClient.healthError = new ApiError(401, 'unauthorized');
  assert.equal(await h.actions.restore(), false);
  assert.equal(h.token(), null);
  assert.equal(h.getActiveToken(), null);
  assert.equal(h.store.getState().connection.needsPairing, true);
});

test('failed restore preserves pairing and a retry can recover with current Host metadata', async () => {
  const h = harness();
  h.FakeClient.healthError = new ApiError(0, 'timeout');
  assert.equal(await h.actions.restore(), false);
  assert.equal(h.store.getState().connection.status, 'error');
  assert.equal(h.token(), 'saved-token');
  h.FakeClient.healthError = undefined;
  h.FakeClient.prototype.host = async () => ({ name: '电脑', pluginVersion: '0.1.18', capabilities: { e2e: true } });
  assert.equal(await h.actions.restore(), true);
  assert.equal(h.store.getState().connection.status, 'connected');
  assert.equal(h.store.getState().host.pluginVersion, '0.1.18');
  assert.equal(h.store.getState().connection.error, undefined);
});

test('launch and foreground restore share one in-flight connection', async () => {
  const h = harness();
  const health = deferred();
  let requests = 0;
  h.FakeClient.prototype.health = () => { requests++; return health.promise; };
  const first = h.actions.restore();
  const second = h.actions.restore();
  assert.equal(first, second);
  await Promise.resolve();
  await Promise.resolve();
  health.resolve({ protocol: 1 });
  assert.equal(await first, true);
  assert.equal(requests, 1);
});

test('Host refresh updates both version displays and ignores responses after disconnect', async () => {
  const h = harness();
  await h.actions.restore();
  const client = h.FakeClient.latest;
  client.host = async () => ({ name: '电脑', pluginVersion: '0.1.19' });
  await h.actions.refreshHost();
  assert.equal(h.store.getState().host.pluginVersion, '0.1.19');
  assert.equal(h.store.getState().connection.host.pluginVersion, '0.1.19');
  const response = deferred();
  client.host = () => response.promise;
  client.devices = () => response.promise;
  const hostRefresh = h.actions.refreshHost();
  const deviceRefresh = h.actions.refreshDevices();
  await h.actions.disconnect();
  response.resolve({ pluginVersion: 'old', items: [{ deviceId: 'old' }] });
  await Promise.all([hostRefresh, deviceRefresh]);
  assert.equal(h.store.getState().host, undefined);
  assert.deepEqual(h.store.getState().devices, []);
});

test('removing a device reports failure to its caller without hiding the device', async () => {
  const h = harness();
  await h.actions.restore();
  const device = { deviceId: 'other', name: '手机' };
  h.store.setState({ devices: [device] });
  h.FakeClient.latest.deleteDevice = async () => { throw new ApiError(0, 'network'); };
  await assert.rejects(h.actions.removeDevice('other'), (error) => error.code === 'network');
  assert.deepEqual(h.store.getState().devices, [device]);
});

test('pairing does not retry an invalid code against a second address', async () => {
  const h = harness();
  let requests = 0;
  h.FakeClient.pair = async () => { requests++; throw new ApiError(403, 'invalid-code'); };
  await assert.rejects(h.actions.connect({ baseUrl: 'http://100.64.0.1:8790', altBaseUrl: 'http://192.168.1.1:8790', code: '123456' }));
  assert.equal(requests, 1);
});

test('pairing still falls back to the LAN address after a transport failure', async () => {
  const h = harness();
  const addresses = [];
  h.FakeClient.pair = async (baseUrl) => {
    addresses.push(baseUrl);
    if (addresses.length === 1) throw new ApiError(0, 'timeout');
    return { token: 'paired-token', protocol: 1 };
  };
  await h.actions.connect({ baseUrl: 'http://100.64.0.1:8790', altBaseUrl: 'http://192.168.1.1:8790', code: '123456' });
  assert.equal(addresses.length, 2);
  assert.equal(h.store.getState().connection.baseUrl, 'http://192.168.1.1:8790');
  assert.equal(h.token(), 'paired-token');
});

test('a pairing moves onto the LAN address when both addresses answer', async () => {
  const h = harness();
  h.FakeClient.pair = async () => ({ token: 'paired-token', protocol: 1 });
  // Same host, two addresses: the QR named the Tailscale one, but the phone is
  // on the home Wi-Fi, so both answer and the LAN class must win.
  await h.actions.connect({ baseUrl: 'http://100.100.163.121:8790', altBaseUrl: 'http://192.168.10.40:8790', code: '123456' });
  const connection = h.store.getState().connection;
  assert.equal(connection.baseUrl, 'http://192.168.10.40:8790');
  assert.equal(connection.altBaseUrl, 'http://100.100.163.121:8790', 'the slower address stays as the fallback');
  assert.equal(connection.status, 'connected');
});

test('restore falls back to the cached list when the host is down', async () => {
  const h = harness();
  // What a previous successful session left behind on the phone.
  h.storage.set('dshremote_offline_v1', JSON.stringify({
    savedAt: 1_790_000_000_000,
    host: { name: '电脑' },
    sessions: [{ sessionId: 'cached', title: '缓存里的对话', cwd: 'D:/project' }],
    workspaces: [{ id: 'w', path: 'D:/project' }],
  }));
  h.FakeClient.healthError = new ApiError(0, 'network');
  const restored = await h.actions.restore();
  assert.equal(restored, false, 'the link did not come up');
  const state = h.store.getState();
  assert.deepEqual(state.sessions.map((row) => row.sessionId), ['cached']);
  assert.equal(state.host.name, '电脑');
  assert.equal(state.offlineSince, 1_790_000_000_000);
  assert.equal(state.connection.status, 'error');
  h.FakeClient.healthError = undefined;
});

test('restore races the stored addresses and adopts the LAN one', async () => {
  // The saved pairing used the Tailscale address; the LAN one is the fallback.
  const h = harness({ meta: {
    baseUrl: 'http://100.100.163.121:8790',
    altBaseUrl: 'http://192.168.10.40:8790',
    deviceId: 'phone',
    deviceName: '测试手机',
  } });
  await h.actions.restore();
  assert.equal(h.store.getState().connection.status, 'connected');
  assert.equal(h.store.getState().connection.baseUrl, 'http://192.168.10.40:8790');
  assert.equal(h.store.getState().connection.altBaseUrl, 'http://100.100.163.121:8790');
});

test('returning to the app moves a relayed link onto the LAN address', async () => {
  const h = harness();
  await h.actions.restore();
  // Pretend the link is running over Tailscale with the LAN address in reserve,
  // which is what a phone that paired away from home looks like.
  h.store.setState({
    connection: {
      ...h.store.getState().connection,
      baseUrl: 'http://100.100.163.121:8790',
      altBaseUrl: 'http://192.168.10.40:8790',
    },
  });
  await h.actions.resume();
  assert.equal(h.store.getState().connection.baseUrl, 'http://192.168.10.40:8790');
  assert.equal(h.store.getState().connection.altBaseUrl, 'http://100.100.163.121:8790');
});

test('refresh stores the complete project catalog with all session pages and clears it on disconnect or legacy host', async () => {
  const h = harness();
  await h.actions.restore();
  const client = h.FakeClient.latest;
  const workspaces = Array.from({ length: 17 }, (_, i) => ({ id: 'w' + i, path: 'D:/project-' + i }));
  const cursors = [];
  client.listSessions = async ({ cursor }) => {
    cursors.push(cursor);
    return cursor ? { items: [{ sessionId: 'last', workspaceId: 'w16' }], nextCursor: null }
      : { items: [{ sessionId: 'first', workspaceId: 'w0' }], nextCursor: '100', workspaces };
  };
  await h.actions.refreshSessions();
  assert.deepEqual(cursors, [undefined, '100']);
  assert.deepEqual(h.store.getState().workspaces, workspaces);
  assert.deepEqual(h.store.getState().sessions.map((row) => row.sessionId), ['first', 'last']);
  client.listSessions = async () => ({ items: [] });
  await h.actions.refreshSessions();
  assert.equal(h.store.getState().workspaces, undefined);
  client.listSessions = async () => ({ items: [], workspaces });
  await h.actions.refreshSessions();
  await h.actions.disconnect();
  assert.equal(h.store.getState().workspaces, undefined);
  assert.deepEqual(h.store.getState().sessions, []);
});

test('opening gets current active state; cwd/title events update both chat and project rows', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  assert.equal(h.store.getState().current.active, false);
  client.emit('event', { sessionId: 'a', event: event(2, 'working-directory/change', { cwd: 'D:/new-project' }) });
  client.emit('event', { sessionId: 'a', event: event(3, 'session/title', { title: '新标题' }) });
  assert.equal(h.store.getState().current.cwd, 'D:/new-project');
  assert.equal(h.store.getState().sessions[0].cwd, 'D:/new-project');
  assert.equal(h.store.getState().sessions[0].title, '新标题');
});

test('opening a session keeps the first page small', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  // A turnWindow on open made DSH walk past the turn boundary: asking for 200
  // with minMessages 160 returned 547 messages / 4.5 MB and froze the phone.
  // The opening request must stay at the host default; the 200-message first
  // screen comes from the one-shot /history pass instead.
  assert.equal(client.openedWith, undefined, 'no page options on open');
});

test('a fresh session tops the transcript up to 200 messages by itself', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  const calls = [];
  client.history = async (_id, options) => {
    calls.push(options.maxMessages);
    const seqs = [];
    for (let seq = options.beforeSeq - options.maxMessages + 1; seq <= options.beforeSeq; seq += 1) seqs.push(seq);
    return { records: records(...seqs), cursor: seqs[0], hasMore: true };
  };
  // The host's opening snapshot is one turn, whatever the open request asked for.
  client.emit('snapshot', { sessionId: 'a', records: records(400, 401), cursor: 401, hasMore: true });
  await new Promise((resolve) => setTimeout(resolve, 120));
  // …so the first screenful is paged in right after it lands, in chunks small
  // enough to survive a bad link: four requests of 50.
  assert.deepEqual(calls, [50, 50, 50, 50]);
  assert.ok(h.store.getState().current.events.length > 100, 'transcript grew past the snapshot');
});

test('a failing fill is not retried into a storm', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  let calls = 0;
  client.history = async () => { calls += 1; throw new ApiError(500, 'internal', 'session history failed'); };
  // The host errors, then the session keeps reconnecting: the fill must run once,
  // not once per snapshot (that retry loop froze the phone in 0.3.96).
  for (let i = 0; i < 5; i += 1) {
    client.emit('snapshot', { sessionId: 'a', records: records(400 + i), cursor: 400 + i, hasMore: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(calls, 1, 'the fill ran exactly once, got ' + calls);
});

test('one tap asks for 200 messages, delivered in chunks', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('snapshot', { sessionId: 'a', records: records(400, 401, 402), cursor: 402, hasMore: true });
  const calls = [];
  client.history = async (_id, options) => {
    calls.push({ ...options });
    const seqs = [];
    for (let seq = options.beforeSeq - options.maxMessages + 1; seq <= options.beforeSeq; seq++) seqs.push(seq);
    return { records: records(...seqs), cursor: seqs[0], hasMore: true };
  };
  await h.actions.loadOlderHistory();
  // 200 messages per tap, in four chunks so one dropped request costs little.
  assert.deepEqual(calls.map((call) => call.maxMessages), [50, 50, 50, 50]);
  assert.deepEqual(calls.map((call) => call.beforeSeq), [399, 349, 299, 249]);
  assert.equal(h.store.getState().current.cursor, 200);
  assert.equal(h.store.getState().current.hasMore, true);
  assert.equal(h.store.getState().current.error, undefined);
});

test('a short page does not end the tap: the budget is counted in messages', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('snapshot', { sessionId: 'a', records: records(400), cursor: 400, hasMore: true });
  const calls = [];
  // The host answers every request with 20 messages instead of the 50 asked for
  // (a page is message-aligned). The old loop counted requests and stopped after
  // one page — 150 and 200 therefore looked exactly the same.
  client.history = async (_id, options) => {
    calls.push({ ...options });
    const size = Math.min(20, options.maxMessages);
    const seqs = [];
    for (let seq = options.beforeSeq - size + 1; seq <= options.beforeSeq; seq++) seqs.push(seq);
    return { records: records(...seqs), cursor: seqs[0], hasMore: true };
  };
  await h.actions.loadOlderHistory();
  assert.ok(calls.length >= 4, 'it kept asking until it had the messages, got ' + calls.length + ' requests');
  const collected = h.store.getState().current.events.length;
  assert.ok(collected >= 60, 'and kept every page it received, got ' + collected + ' events');
});

test('a chunk that fails keeps what already arrived instead of dropping the page', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('snapshot', { sessionId: 'a', records: records(400), cursor: 400, hasMore: true });
  let call = 0;
  client.history = async (_id, options) => {
    call += 1;
    if (call > 1) throw new ApiError(408, 'timeout', '请求超时');
    // A short first page (20 of the 200 asked for), then the link drops.
    const seqs = [];
    for (let seq = options.beforeSeq - 19; seq <= options.beforeSeq; seq++) seqs.push(seq);
    return { records: records(...seqs), cursor: seqs[0], hasMore: true };
  };
  await h.actions.loadOlderHistory();
  assert.equal(h.store.getState().current.cursor, 380, 'the first chunk is applied');
  assert.equal(h.store.getState().current.error, undefined, 'a partial page is not a dead link');
});

test('a first chunk that fails is reported', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('snapshot', { sessionId: 'a', records: records(400), cursor: 400, hasMore: true });
  client.history = async () => { throw new ApiError(408, 'timeout', '请求超时'); };
  await h.actions.loadOlderHistory();
  assert.match(h.store.getState().current.error, /超时|timeout/i);
});

test('late history response cannot enter another session or a reopened instance', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('snapshot', { sessionId: 'a', records: records(100), hasMore: true });
  const wait = deferred(); client.history = () => wait.promise;
  const older = h.actions.loadOlderHistory();
  await h.actions.openSession('b'); await h.actions.openSession('a');
  wait.resolve({ records: records(1), hasMore: false }); await older;
  assert.equal(h.store.getState().current.events.length, 0);
});

test('a late detail response cannot reopen a session after navigating away', async () => {
  const h = harness(); await h.actions.restore();
  const client = h.FakeClient.latest; const wait = deferred(); client.getSession = () => wait.promise;
  const opening = h.actions.openSession('a');
  await h.actions.closeSession();
  // The detail read and the subscription start together, so the subscription is
  // already open; closeSession is what releases it (P2-3).
  assert.deepEqual(client.opened, ['a']);
  assert.deepEqual(client.closed, ['a']);
  wait.resolve({ header: { cwd: 'D:/stale' }, state: { running: true } });
  await opening;
  const current = h.store.getState().current;
  assert.equal(current.sessionId, undefined);
  assert.equal(current.cwd, undefined, 'a stale detail must not repopulate the closed session');
  assert.equal(current.running, false);
  assert.equal(current.error, undefined, 'a stale open stays silent');
  assert.deepEqual(client.opened, ['a'], 'the late detail never reopens the session');
});

test('the follow subscription and the detail read start together', async () => {
  const h = harness(); await h.actions.restore();
  const client = h.FakeClient.latest;
  const wait = deferred();
  client.getSession = () => wait.promise;
  const opening = h.actions.openSession('a');
  assert.deepEqual(client.opened, ['a'], 'GET /v1/sessions/:id must not gate the subscription');
  wait.resolve({ header: { cwd: 'D:/detail' }, state: { running: true } });
  await opening;
  assert.equal(h.store.getState().current.cwd, 'D:/detail');
  assert.equal(h.store.getState().current.running, true);
});

test('a failed detail read keeps the subscription and still reports the error', async () => {
  const h = harness(); await h.actions.restore();
  const client = h.FakeClient.latest;
  client.getSession = async () => { throw new ApiError(500, 'internal', '详情读取失败'); };
  await h.actions.openSession('a');
  assert.deepEqual(client.opened, ['a'], 'the follow subscription survives a failed detail read');
  assert.deepEqual(client.closed, []);
  const current = h.store.getState().current;
  assert.equal(current.sessionId, 'a');
  assert.equal(current.loading, false);
  assert.match(current.error, /详情读取失败/);
});

test('a failed subscription keeps the merged detail and reports the error', async () => {
  const h = harness(); await h.actions.restore();
  const client = h.FakeClient.latest;
  client.openSession = async () => { throw new ApiError(0, 'stream-unavailable'); };
  client.getSession = async () => ({ header: { cwd: 'D:/detail' }, state: { running: true } });
  await h.actions.openSession('a');
  const current = h.store.getState().current;
  assert.equal(current.cwd, 'D:/detail');
  assert.equal(current.running, true);
  assert.equal(current.loading, false);
  assert.ok(current.error);
});

test('resume leaves a live follow stream alone', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('event', { sessionId: 'a', event: event(2, 'assistant/message', { message: { id: 'm2', content: [{ type: 'text', text: '保留' }] } }) });
  client.opened = [];
  await h.actions.resume();
  assert.deepEqual(client.opened, [], 'returning from the background must not re-subscribe');
  const current = h.store.getState().current;
  assert.equal(current.sessionId, 'a');
  assert.equal(current.events.length, 1, 'the transcript survives a resume');
  assert.equal(h.store.getState().connection.status, 'connected');
});

test('resume re-opens the session once the stream is gone', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('close', { willReconnect: false });
  client.opened = [];
  await h.actions.resume();
  assert.deepEqual(client.opened, ['a'], 'a dropped stream is re-subscribed on resume');
  assert.equal(h.store.getState().current.sessionId, 'a');
});

test('re-opening after a dropped stream keeps and merges the transcript', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('snapshot', { sessionId: 'a', records: records(5), cursor: 5, hasMore: false });
  assert.equal(h.store.getState().current.loading, false);
  client.emit('close', { willReconnect: false });
  const reopened = deferred();
  client.openSession = (id) => { client.opened.push(id); return reopened.promise; };
  const resuming = h.actions.resume();
  await Promise.resolve();
  await Promise.resolve();
  const during = h.store.getState().current;
  assert.equal(during.sessionId, 'a');
  assert.equal(during.loading, false, 'no skeleton while re-opening');
  assert.deepEqual(during.events.map((item) => item.seq), [5], 'messages stay visible while the host re-opens');
  reopened.resolve({ subscriptionId: 's2' });
  await resuming;
  client.emit('snapshot', { sessionId: 'a', records: records(9), cursor: 9, hasMore: false });
  assert.deepEqual(h.store.getState().current.events.map((item) => item.seq), [5, 9], 'the snapshot merges instead of replacing');
});

test('a successful refresh clears a sticky connection error', async () => {
  const h = harness(); await h.actions.restore();
  const client = h.FakeClient.latest;
  client.emit('open');
  h.store.setState({ connection: { ...h.store.getState().connection, status: 'error', error: '连接 Host 超时（请求超时）' } });
  await h.actions.refreshSessions();
  const connection = h.store.getState().connection;
  assert.equal(connection.error, undefined, 'the banner message is dropped once the host answers');
  assert.equal(connection.status, 'connected');
});

test('one dropped SSE reconnect stays quiet, two in a row surface a banner', async () => {
  const h = harness(); await h.actions.restore();
  const client = h.FakeClient.latest;
  client.emit('open');
  client.emit('error', { code: 'stream-dropped', message: 'Network request failed' });
  client.emit('close', { willReconnect: true });
  let connection = h.store.getState().connection;
  assert.equal(connection.error, undefined, 'a single drop on a relayed link is normal');
  assert.equal(connection.status, 'connecting');

  client.emit('error', { code: 'stream-dropped', message: 'Network request failed' });
  client.emit('close', { willReconnect: true });
  connection = h.store.getState().connection;
  assert.equal(connection.status, 'error');
  assert.match(connection.error, /实时连接不稳定/);

  client.emit('open');
  connection = h.store.getState().connection;
  assert.equal(connection.status, 'connected');
  assert.equal(connection.error, undefined, 'a successful reconnect clears the banner');
});

test('unexpected subscription closure stops busy state without deleting content', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');  const client = h.FakeClient.latest;
  client.emit('assistant', { sessionId: 'a', frame: { type: 'chunk', chunk: { type: 'text-delta', text: '保留回复' } } });
  client.emit('subscriptionClosed', { sessionId: 'a', subscriptionId: 's', reason: 'stream-error' });
  const state = h.store.getState().current;
  assert.equal(state.streaming.text, '保留回复'); assert.equal(state.streaming.active, false);
  assert.equal(state.loading, false); assert.equal(state.running, false);
  assert.ok(state.error);
});

test('resolved approvals leave both global and current queues without requiring SSE echo', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  h.FakeClient.latest.emit('approval', { id: 'ask', sessionId: 'a' });
  await h.actions.answerApproval('ask', 'allow');
  assert.equal(h.store.getState().approvals.length, 0);
  await h.actions.closeSession(); await h.actions.openSession('a');
  assert.equal(h.store.getState().current.pendingApprovals.length, 0);
});

const questionBatch = (id, sessionId = 'a') => ({
  id, sessionId, callId: 'call-7', requestedAt: 1763000000000,
  questions: [{ id: 'q1', question: '用哪个？', options: [{ label: 'Cloudflare' }] }],
});

test('question batches stage for the open session and answer, decline, or resolve away', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const client = h.FakeClient.latest;
  client.emit('question', questionBatch('qst_1'));
  assert.deepEqual(h.store.getState().questions.map((item) => item.id), ['qst_1']);
  assert.deepEqual(h.store.getState().current.pendingQuestions.map((item) => item.id), ['qst_1']);

  let posted;
  client.answerQuestion = async (id, body) => { posted = { id, body }; return { resolved: true }; };
  const submission = { answers: [{ questionId: 'q1', selected: ['Cloudflare'] }] };
  await h.actions.answerQuestion('qst_1', submission);
  assert.deepEqual(posted, { id: 'qst_1', body: submission });
  assert.equal(h.store.getState().questions.length, 0);
  assert.equal(h.store.getState().current.pendingQuestions.length, 0);

  client.emit('question', questionBatch('qst_2'));
  await h.actions.answerQuestion('qst_2');
  assert.deepEqual(posted, { id: 'qst_2', body: { declined: true } });

  client.emit('question', questionBatch('qst_3'));
  client.emit('questionResolved', { id: 'qst_3', outcome: 'answered' });
  assert.equal(h.store.getState().current.pendingQuestions.length, 0);

  client.emit('question', questionBatch('qst_4'));
  client.answerQuestion = async () => { throw new ApiError(410, 'question-gone'); };
  await h.actions.answerQuestion('qst_4', submission);
  assert.equal(h.store.getState().current.pendingQuestions.length, 0, 'question-gone drops the card');
  assert.equal(h.store.getState().current.error, undefined, 'question-gone stays silent');
});

test('GET /v1/questions re-syncs pending batches only for capable hosts', async () => {
  const h = harness(); await h.actions.restore();
  h.store.setState({ host: { hostId: 'host', name: 'fixture', capabilities: { problemQuestions: true } } });
  const client = h.FakeClient.latest;
  let calls = 0;
  client.questions = async () => {
    calls++;
    return { items: [questionBatch('qst_sync'), questionBatch('qst_other', 'b')] };
  };
  await h.actions.openSession('a');
  assert.equal(calls, 1, 'opening a session re-reads the question queue');
  assert.deepEqual(h.store.getState().current.pendingQuestions.map((item) => item.id), ['qst_sync']);
  assert.deepEqual(h.store.getState().questions.map((item) => item.id), ['qst_sync', 'qst_other'],
    "every session's batch is kept so the project list can badge the row that is blocked");

  client.emit('question', questionBatch('qst_stale'));
  assert.deepEqual(h.store.getState().current.pendingQuestions.map((item) => item.id), ['qst_sync', 'qst_stale']);
  await h.actions.refreshQuestions();
  assert.deepEqual(h.store.getState().current.pendingQuestions.map((item) => item.id), ['qst_sync'],
    'the GET snapshot drops batches the host no longer lists');

  h.store.setState({ host: { hostId: 'host', name: 'fixture' } });
  const afterPrune = calls;
  await h.actions.refreshQuestions();
  assert.equal(calls, afterPrune, 'a host without the flag is never polled');

  h.store.setState({ host: { hostId: 'host', name: 'fixture', capabilities: { problemQuestions: true } } });
  client.questions = async () => { throw new ApiError(404, 'not-found'); };
  await h.actions.refreshQuestions();
  assert.equal(h.store.getState().current.error, undefined, 'an older endpoint fails silently');
});

test('refreshPrompts re-reads approvals the phone never saw, for every session', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  h.store.setState({ host: { hostId: 'host', name: 'fixture', capabilities: { problemQuestions: true } } });
  const client = h.FakeClient.latest;
  client.questions = async () => ({ items: [questionBatch('qst_a'), questionBatch('qst_b', 'b')] });
  client.approvals = async () => ({
    items: [
      { id: 'apr_missed', sessionId: 'a', tool: 'bash', reason: 'run', requestedAt: 1 },
      { id: 'apr_other', sessionId: 'b', tool: 'bash', reason: 'run', requestedAt: 2 }
    ]
  });
  await h.actions.refreshPrompts();
  assert.deepEqual(h.store.getState().approvals.map((item) => item.id), ['apr_missed', 'apr_other']);
  assert.deepEqual(h.store.getState().current.pendingApprovals.map((item) => item.id), ['apr_missed'],
    'only the open session feeds the sheet; the rest only feeds the list badges');
  assert.deepEqual(h.store.getState().questions.map((item) => item.id), ['qst_a', 'qst_b']);
  assert.deepEqual(h.store.getState().current.pendingQuestions.map((item) => item.id), ['qst_a']);

  // Answered on the desktop: the next read drops it on both surfaces.
  client.approvals = async () => ({ items: [] });
  await h.actions.refreshPrompts();
  assert.equal(h.store.getState().approvals.length, 0);
  assert.equal(h.store.getState().current.pendingApprovals.length, 0);
});

test('a final state frame flushes buffered assistant deltas before stopping the stream', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  h.FakeClient.latest.emit('assistant', { sessionId: 'a', frame: { type: 'chunk', chunk: { type: 'text-delta', text: '完整尾句' } } });
  h.FakeClient.latest.emit('state', { sessionId: 'a', state: { running: false } });
  const current = h.store.getState().current;
  assert.equal(current.streaming.text, '完整尾句');
  assert.equal(current.streaming.active, false);
  assert.equal(current.active, false);
});


test('task projections survive a truncated snapshot and receive real team/todo updates', async () => {
  const h = harness(); await h.actions.restore(); await h.actions.openSession('a');
  const c = h.FakeClient.latest;
  c.emit('snapshot', { sessionId: 'a', records: records(100), projections: { values: {
    todos: [{ content: '执行验证', status: 'in_progress' }],
    agentTeam: { tasks: [{ id: 'task-1', subject: '适配手机端', status: 'pending', revision: 2 }] },
  } } });
  assert.equal(h.store.getState().current.todos[0].content, '执行验证');
  assert.equal(h.store.getState().current.teamTasks.length, 1);
  c.emit('event', { sessionId: 'a', event: event(101, 'team/task', { task: { id: 'task-1', subject: '适配手机端', status: 'completed', revision: 3 } }) });
  c.emit('event', { sessionId: 'a', event: event(102, 'team/task', { task: { id: 'task-1', subject: '过期消息', status: 'pending', revision: 1 } }) });
  assert.equal(h.store.getState().current.teamTasks[0].status, 'completed');
  c.emit('event', { sessionId: 'a', event: event(103, 'todo/write', { todos: [] }) });
  assert.deepEqual(h.store.getState().current.todos, { todos: [] });
  c.emit('event', { sessionId: 'a', event: event(104, 'turn/start') });
  assert.equal(h.store.getState().current.todos, undefined);
  assert.equal(h.store.getState().current.teamTasks.length, 1);
  await h.actions.disconnect();
});

/* ------------------------- 上限调大以后，被截断的档案要能继续（0.4.82） */

test('raising the archive limit lifts a truncation left over from the old cap', async () => {
  const h = harness();
  const MB = 1024 * 1024;
  // 用户 2026-12-10 的现场：196.8 MB 卡在旧的 200 MB 上限下，档案被标成「已截断」。
  h.store.setState({
    archives: {
      a: {
        title: '被 200 MB 卡住的对话',
        projectId: null,
        mode: 'snapshot',
        savedAt: 1,
        lastSeq: 10,
        bytes: 196.8 * MB,
        events: 12,
        firstSeq: 1,
        updatedAt: 1,
        truncated: true,
        file: 'archives/a.jsonl',
      },
    },
  });
  // 上限没变：截断照旧（当时确实放不下了）。
  await h.actions.setArchiveLimit(200 * MB);
  assert.equal(h.store.getState().archives.a.truncated, true);
  // 调到 4 GB：当时那个「满」已经不成立，标记必须撤掉，否则永远下不动。
  const applied = await h.actions.setArchiveLimit(4096 * MB);
  assert.equal(applied, 4096 * MB);
  assert.equal(h.store.getState().archives.a.truncated, false);
  // 档案本身、模式都不该被这次调整动过（只是允许继续）。
  assert.equal(h.store.getState().archives.a.bytes, 196.8 * MB);
  assert.equal(h.store.getState().archives.a.mode, 'snapshot');
});

/* ------------------- 持续档案的后台追更：回合没结束也要先收到内容 */

const archiveEntry = (mode = 'follow') => ({
  title: '持续下载的对话', projectId: null, mode, savedAt: 1, lastSeq: 1,
  bytes: 10, events: 1, firstSeq: 1, updatedAt: 1, truncated: false, file: 'archives/a.jsonl',
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a running followed session that is not on screen gets a background subscription', async () => {
  const h = harness();
  await h.actions.restore();
  await tick();
  const client = h.FakeClient.latest;
  h.store.setState({
    connection: { ...h.store.getState().connection, status: 'connected' },
    sessions: [
      { sessionId: 'a', title: '正在跑', cwd: 'D:/old', active: true, running: true },
      { sessionId: 'b', title: '当前页', cwd: 'D:/old', active: true, running: false },
    ],
    current: { ...h.store.getState().current, sessionId: 'b' },
    archives: { a: archiveEntry() },
  });
  client.emit('status', { sessionId: 'a', running: true, active: true });
  await tick();

  assert.ok(client.opened.includes('a'), '回合刚开始就该打开后台订阅，而不是等结束');
  assert.deepEqual(client.openedWith, {
    maxMessages: 1,
    turnWindow: { minMessages: 1, minTurns: 1 },
    assistantStream: true,
  });

  // 回合结束：后台订阅收掉，之后的增量交给 catchUp。
  client.emit('status', { sessionId: 'a', running: false, active: true });
  await tick();
  assert.ok(client.closed.includes('a'));
});

test('the current session and snapshot-mode archives do not get a second background subscription', async () => {
  const h = harness();
  await h.actions.restore();
  await tick();
  const client = h.FakeClient.latest;
  h.store.setState({
    connection: { ...h.store.getState().connection, status: 'connected' },
    sessions: [
      { sessionId: 'a', title: '当前页', cwd: 'D:/old', active: true, running: true },
      { sessionId: 'b', title: '快照', cwd: 'D:/old', active: true, running: true },
    ],
    current: { ...h.store.getState().current, sessionId: 'a' },
    archives: { a: archiveEntry('follow'), b: archiveEntry('snapshot') },
  });
  client.emit('status', { sessionId: 'a', running: true, active: true });
  client.emit('status', { sessionId: 'b', running: true, active: true });
  await tick();
  assert.equal(client.opened.includes('a'), false);
  assert.equal(client.opened.includes('b'), false);
});

test('hello adopts wanted background subscriptions and closes stale ones', async () => {
  const h = harness();
  await h.actions.restore();
  await tick();
  const client = h.FakeClient.latest;
  h.store.setState({
    connection: { ...h.store.getState().connection, status: 'connected' },
    sessions: [{ sessionId: 'a', title: '后台追更', cwd: 'D:/old', active: true, running: true }],
    current: { ...h.store.getState().current, sessionId: 'b' },
    archives: { a: archiveEntry('follow') },
  });
  client.emit('hello', {
    protocol: 1,
    subscriptions: [
      { subscriptionId: 'sub-a', sessionId: 'a' },
      { subscriptionId: 'sub-b', sessionId: 'b' },
      { subscriptionId: 'sub-x', sessionId: 'x' },
    ],
  });
  await tick();
  assert.equal(client.closed.includes('a'), false, 'wanted subscription is adopted, not closed');
  assert.equal(client.opened.includes('a'), false, 'adopted subscription does not need reopening');
  assert.equal(client.closed.includes('b'), false, 'the open page owns its own subscription');
  assert.ok(client.closed.includes('x'), 'an orphan from a killed app process is closed');
});

test('a project-followed snapshot archive is converted even when only workspaceId is stored', async () => {
  const h = harness();
  const entry = { ...archiveEntry('snapshot') };
  h.storage.set('dshremote_archive_follow_projects_v2:host', JSON.stringify(['workspace:ws-1']));
  h.storage.set('dshremote_archives_v2:host', JSON.stringify({ a: entry }));
  await h.actions.restore();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const client = h.FakeClient.latest;
  h.store.setState({ archives: { a: entry } });
  client.listSessions = async () => ({
    items: [{ sessionId: 'a', workspaceId: 'ws-1', title: '词工', running: false, blank: false, updatedAt: entry.updatedAt }],
  });
  await h.actions.refreshSessions();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.store.getState().archives.a.mode, 'follow',
    'project follow must match the stored workspace:<id> key, not the raw workspaceId');
});

test('hello reopens a background subscription the server no longer has', async () => {
  const h = harness();
  await h.actions.restore();
  await tick();
  const client = h.FakeClient.latest;
  h.store.setState({
    connection: { ...h.store.getState().connection, status: 'connected' },
    sessions: [{ sessionId: 'a', title: '后台追更', cwd: 'D:/old', active: true, running: true }],
    current: { ...h.store.getState().current, sessionId: 'b' },
    archives: { a: archiveEntry('follow') },
  });
  client.emit('status', { sessionId: 'a', running: true, active: true });
  await tick();
  assert.ok(client.opened.includes('a'));
  client.opened = [];

  // The host restarted / dropped the follow while the phone was offline:
  // hello no longer lists it. The store must not keep believing it is live.
  client.emit('hello', { protocol: 1, subscriptions: [] });
  await tick();
  assert.ok(client.opened.includes('a'), 'lost background subscription is reopened after hello');
});

/** 让 store 的旁路写入能够在测试里留下真实文件（其余测试只用空桩）。 */
function memoryFileSystem() {
  const files = new Map();
  const uriOf = (parts) => parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
  class Directory {
    constructor(...parts) { this.uri = uriOf(parts); }
    create() {}
    list() { return []; }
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
      const content = files.get(this.uri) ?? '';
      files.delete(this.uri);
      files.set(target.uri, content);
    }
  }
  return {
    module: {
      Directory,
      File,
      Paths: { document: new Directory('file:///document') },
      EncodingType: { UTF8: 'utf8', Base64: 'base64' },
    },
    files,
  };
}

test('assistant stream frames are written to the live sidecar and cleared by a final event', async () => {
  const fs = memoryFileSystem();
  const h = harness({ fileSystem: fs.module });
  const entry = { ...archiveEntry('follow'), file: 'archives/host/b.jsonl' };
  // hydrateArchives() 从 AsyncStorage 读索引；旁路写入还会在 archives 模块里
  // 查同一条，所以两边都要有它。
  h.storage.set('dshremote_archives_v2:host', JSON.stringify({ b: entry }));
  await h.actions.restore();
  await tick();
  const client = h.FakeClient.latest;
  h.store.setState({
    connection: { ...h.store.getState().connection, status: 'connected' },
    sessions: [{ sessionId: 'b', title: '当前页', cwd: 'D:/old', active: true, running: true }],
    current: { ...h.store.getState().current, sessionId: 'b' },
    archives: { ...h.store.getState().archives, b: entry },
  });

  client.emit('assistant', {
    sessionId: 'b',
    frame: { type: 'start', attemptId: 'att', revision: 1, startedAfterSeq: 1 },
  });
  client.emit('assistant', {
    sessionId: 'b',
    frame: {
      type: 'chunk', attemptId: 'att', revision: 2, index: 0,
      chunk: { type: 'text-delta', text: '已经显示出来' },
    },
  });
  const path = 'file:///document/archives/host/b.jsonl.live.json';
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.ok(fs.files.has(path), 'streaming text should be on disk before assistant/message arrives');
  const live = JSON.parse(fs.files.get(path));
  assert.equal(live.text, '已经显示出来');
  assert.equal(live.startedAfterSeq, 1);

  // assistant/attempt 是「这次尝试结束但没有最终正文」的 durable 事件：旁路必须
  // 马上失效，不能等下一个回合。
  client.emit('event', {
    sessionId: 'b',
    event: { type: 'assistant/attempt', seq: 2, data: {} },
  });
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fs.files.has(path), false);
});
