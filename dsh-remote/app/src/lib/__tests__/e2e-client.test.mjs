import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceLoader } from './load-source.mjs';
import { wrapE2E } from './e2e-host.mjs';

const crypto = sourceLoader()('crypto');
const { RemoteClient } = sourceLoader()('client');

test('REST calls travel through /v1/e2e with no token in headers and no plaintext in the body', async () => {
  const outer = [];
  const inner = async (url, init) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ hostId: 'h1', name: '电脑', protocol: 1, secret: 'top-secret-value' }),
  });
  const wrapped = wrapE2E(inner, { token: 'device-token' });
  const client = new RemoteClient({
    baseUrl: 'http://localhost:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: async (url, init) => {
      outer.push({ url: String(url), init });
      return wrapped(url, init);
    },
  });
  const host = await client.host();
  assert.equal(host.secret, 'top-secret-value');
  const request = outer.find((entry) => entry.url.endsWith('/v1/e2e'));
  assert.ok(request, 'the request went to /v1/e2e');
  assert.equal(request.init.headers.Authorization, undefined);
  assert.equal(String(request.init.body).includes('top-secret-value'), false);
  assert.equal(String(request.init.body).includes('device-token'), false);
  assert.match(request.init.headers['x-dsh-session'], /sess-/);
});

test('a session the host no longer knows is re-handshaken once and the request succeeds', async () => {
  let handshakes = 0;
  let e2eCalls = 0;
  const inner = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) });
  const wrapped = wrapE2E(inner, { token: 'device-token' });
  const client = new RemoteClient({
    baseUrl: 'http://localhost:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: async (url, init) => {
      const text = String(url);
      if (text.endsWith('/v1/handshake')) handshakes += 1;
      if (text.endsWith('/v1/e2e')) {
        e2eCalls += 1;
        if (e2eCalls === 1) {
          return { ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'unauthorized', message: 'unknown session' } }) };
        }
      }
      return wrapped(url, init);
    },
  });
  assert.deepEqual(await client.host(), { ok: true });
  assert.equal(handshakes, 2);
  assert.equal(e2eCalls, 2);
});

test('a reordered request rejected by an older host retries on the same session without re-pairing', async () => {
  let handshakes = 0;
  let e2eCalls = 0;
  let unauthorized = 0;
  const inner = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) });
  const wrapped = wrapE2E(inner, { token: 'device-token' });
  const client = new RemoteClient({
    baseUrl: 'http://localhost:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: async (url, init) => {
      const text = String(url);
      if (text.endsWith('/v1/handshake')) handshakes += 1;
      if (text.endsWith('/v1/e2e')) {
        e2eCalls += 1;
        // What plugin 0.3.48 returns when a lower sequence number arrives after
        // a higher one: an expired session is NOT the problem.
        if (e2eCalls === 1) {
          return { ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'unauthorized', message: 'invalid encrypted request' } }) };
        }
      }
      return wrapped(url, init);
    },
  });
  client.on('unauthorized', () => { unauthorized += 1; });
  assert.deepEqual(await client.host(), { ok: true });
  assert.equal(handshakes, 1, 'the same encrypted session is still valid');
  assert.equal(e2eCalls, 2);
  assert.equal(unauthorized, 0);
});

test('repeated encrypted-request rejection is not reported as an invalid pairing', async () => {
  let handshakes = 0;
  let e2eCalls = 0;
  const inner = async () => ({ ok: true, status: 200, text: async () => '{}' });
  const wrapped = wrapE2E(inner, { token: 'device-token' });
  const client = new RemoteClient({
    baseUrl: 'http://localhost:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: async (url, init) => {
      const text = String(url);
      if (text.endsWith('/v1/handshake')) {
        handshakes += 1;
      }
      if (text.endsWith('/v1/e2e')) {
        e2eCalls += 1;
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'unauthorized', message: 'invalid encrypted request' } }) };
      }
      return wrapped(url, init);
    },
  });
  let unauthorized = 0;
  client.on('unauthorized', () => { unauthorized += 1; });
  await assert.rejects(client.host(), (error) => error.code === 'encrypted-request-rejected');
  // Retried a few times on each session, then handshook once more; never told
  // the user to pair again because the handshake itself kept succeeding.
  assert.equal(handshakes, 2);
  assert.equal(e2eCalls, 6);
  assert.equal(unauthorized, 0);
});

test('a legacy device migrates with one bearer-authenticated handshake and then talks encrypted', async () => {
  const handshakes = [];
  const inner = async (url) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ hostId: 'h1', capabilities: { e2e: true } }),
  });
  const wrapped = wrapE2E(inner, { token: 'device-token', legacyMigration: true });
  const client = new RemoteClient({
    baseUrl: 'http://localhost:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/v1/handshake')) handshakes.push(init.headers ?? {});
      return wrapped(url, init);
    },
  });
  const host = await client.host();
  assert.equal(host.hostId, 'h1');
  assert.equal(handshakes.length, 2, 'first without token, retry with token');
  assert.equal(handshakes[0].Authorization, undefined);
  assert.equal(handshakes[1].Authorization, 'Bearer device-token');
  // 之后的请求不再带 bearer token。
  await client.host();
  assert.equal(handshakes.length, 2);
});

test('pairing waits for the computer confirmation and never sends the code or token in the clear', async () => {
  const host = crypto.newKeyPair();
  const requestId = 'req-1';
  const state = { verified: false, approved: false };
  const seenBodies = [];
  const hostSeq = { value: 0 };
  const token = 'f'.repeat(64);
  const fetchImpl = async (url, init) => {
    const text = String(url);
    const body = init.body ? JSON.parse(init.body) : {};
    seenBodies.push({ url: text, body });
    if (text.endsWith('/v1/pair/start')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ protocol: 1, requestId, hostKey: crypto.b64uEncode(host.publicKey), expiresAt: Date.now() + 120000 }),
      };
    }
    if (text.endsWith('/v1/pair/verify') || text.endsWith('/v1/pair/status')) {
      const phonePublicKey = crypto.b64uDecode(seenBodies.find((entry) => entry.url.endsWith('/v1/pair/start')).body.pubKey);
      const pairingKey = crypto.hkdf(
        crypto.sharedSecret(phonePublicKey, host.secretKey),
        crypto.utf8('dshremote-pair-v1'),
        'pair|' + requestId,
        32,
      );
      const phoneSeq = text.endsWith('/v1/pair/verify') ? 1 : 2 + (seenBodies.filter((entry) => entry.url.endsWith('/v1/pair/status')).length - 1);
      const opened = crypto.open(pairingKey, 0, phoneSeq, crypto.b64uDecode(body.data));
      assert.notEqual(opened, null);
      const payload = JSON.parse(crypto.utf8Decode(opened));
      let reply;
      if (text.endsWith('/v1/pair/verify')) {
        assert.equal(payload.code, '123456');
        state.verified = true;
        reply = { ok: true };
      } else {
        if (state.verified) state.approved = true;
        reply = state.approved ? { state: 'approved', token, deviceId: 'device-1', protocol: 1 } : { state: 'pending' };
      }
      hostSeq.value += 1;
      const data = crypto.b64uEncode(crypto.seal(pairingKey, 1, hostSeq.value, crypto.utf8(JSON.stringify(reply))));
      return { ok: true, status: 200, text: async () => JSON.stringify({ data }) };
    }
    throw new Error('unexpected ' + text);
  };
  const progress = [];
  const result = await RemoteClient.pair('http://localhost:8790', '123456', '手机', {
    fetchImpl,
    timeoutMs: 1000,
    deviceId: 'device-1',
    onProgress: (entry) => progress.push(entry.phase),
  });
  assert.equal(result.token, token);
  assert.equal(result.deviceId, 'device-1');
  assert.equal(state.verified, true);
  assert.equal(state.approved, true);
  assert.deepEqual(progress, ['waiting-code', 'waiting-approval']);
  // The plaintext pairing code and the token never appear in any request body.
  for (const entry of seenBodies) {
    assert.equal(JSON.stringify(entry.body).includes('123456'), false);
    assert.equal(JSON.stringify(entry.body).includes(token), false);
  }
});

test('the client advertises deflate and decodes compressed encrypted responses', async () => {
  let handshakeBody;
  const inner = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ hostId: 'h1', big: 'x'.repeat(4000) }),
  });
  const wrapped = wrapE2E(inner, { token: 'device-token', compress: true });
  const client = new RemoteClient({
    baseUrl: 'http://localhost:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/v1/handshake')) handshakeBody = JSON.parse(init.body);
      return wrapped(url, init);
    },
  });
  const host = await client.host();
  assert.equal(host.hostId, 'h1');
  assert.equal(host.big.length, 4000);
  assert.deepEqual(handshakeBody.caps, ['deflate']);
});
