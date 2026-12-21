import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceLoader } from './load-source.mjs';

const session = sourceLoader()('secure-session');

test('host URLs are recognised on every known origin (route rewritten to LAN/public)', () => {
  const origins = ['http://192.168.1.4:8790', 'https://dev.example.com'];
  assert.equal(session.isHostV1Url('http://192.168.1.4:8790/v1/sessions/s1/file?format=bytes', origins), true);
  assert.equal(session.isHostV1Url('https://dev.example.com/v1/e2e/blob', origins), true);
  assert.equal(session.isHostV1Url('https://other.example.com/v1/file', origins), false);
  assert.equal(session.isHostV1Url('https://dev.example.com/other/path', origins), false);
});

test('splitHostUrl keeps the origin the URL was rewritten to', () => {
  const parts = session.splitHostUrl(
    'http://192.168.1.4:8790/v1/sessions/s1/file?format=bytes&path=a%2Fb',
    ['https://dev.example.com', 'http://192.168.1.4:8790'],
  );
  assert.deepEqual(parts, {
    origin: 'http://192.168.1.4:8790',
    path: '/v1/sessions/s1/file',
    query: 'format=bytes&path=a%2Fb',
  });
  assert.equal(session.splitHostUrl('https://other/v1/x', ['http://192.168.1.4:8790']), null);
});

test('known host origins survive the gap while the encrypted channel is down', () => {
  const channel = {
    baseUrl: 'http://192.168.1.4:8790',
    origins: ['http://192.168.1.4:8790', 'https://dev.example.com'],
    fetchBlob: async () => { throw new Error('not used'); },
  };
  session.setSecureChannel(channel);
  session.setSecureChannel(null);
  assert.equal(session.getSecureChannel(), null);
  const known = session.getKnownHostOrigins();
  assert.ok(known.includes('http://192.168.1.4:8790'));
  assert.ok(known.includes('https://dev.example.com'));
  // 空档里仍能把主机 URL 认出来（下载会等加密通道，而不是退回明文）。
  assert.equal(session.isHostV1Url('https://dev.example.com/v1/e2e/blob', known), true);
});
