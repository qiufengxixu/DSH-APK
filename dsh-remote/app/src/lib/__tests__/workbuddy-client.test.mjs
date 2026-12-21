import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';
import { wrapE2E } from './e2e-host.mjs';

const { RemoteClient } = sourceLoader()('client');

function fakeResponse(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('workbuddyCheck posts the password in the body and keeps it out of the URL', async () => {
  let seen;
  let outerBody = '';
  const wrapped = wrapE2E(async (url, init) => {
    seen = { url, init };
    return fakeResponse({ ok: true, checkedAt: 1, mode: 'panel', items: [] });
  }, { token: 'device-token' });
  const client = new RemoteClient({
    baseUrl: 'http://192.168.10.40:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/v1/e2e')) outerBody += String(init.body);
      return wrapped(url, init);
    },
  });
  const result = await client.workbuddyCheck('secret');
  assert.equal(seen.url, 'http://192.168.10.40:8790/v1/workbuddy/check');
  assert.equal(seen.init.method, 'POST');
  assert.deepEqual(JSON.parse(seen.init.body), { password: 'secret' });
  assert.equal(outerBody.includes('secret'), false, '密码不出现在明文的网络请求里');
  assert.equal(result.ok, true);
});

test('an empty password sends an empty object, so the host runs public checks only', async () => {
  let body;
  const wrapped = wrapE2E(async (_url, init) => {
    body = init.body;
    return fakeResponse({ ok: true, checkedAt: 1, mode: 'public', items: [] });
  }, { token: 'device-token' });
  const client = new RemoteClient({
    baseUrl: 'http://192.168.10.40:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: wrapped,
  });
  await client.workbuddyCheck('');
  assert.deepEqual(JSON.parse(body), {});
});
