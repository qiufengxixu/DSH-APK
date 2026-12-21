import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceLoader } from './load-source.mjs';

const storage = new Map();
const hosts = sourceLoader({
  '@react-native-async-storage/async-storage': {
    getItem: async (key) => storage.get(key) ?? null,
    setItem: async (key, value) => { storage.set(key, value); },
    removeItem: async (key) => { storage.delete(key); },
  },
})('hosts');
const {
  hostDisplayName,
  hostRecordFromMeta,
  hostRecordId,
  loadHosts,
  summarizeHosts,
  upsertHost,
  sanitizeHostKey,
} = hosts;

test('display name prefers the local alias, then the computer name, then the address', () => {
  assert.equal(hostDisplayName({ alias: '书房', name: 'DESKTOP-1', baseUrl: 'http://10.0.0.2:8790' }), '书房');
  assert.equal(hostDisplayName({ name: 'DESKTOP-1', baseUrl: 'http://10.0.0.2:8790' }), 'DESKTOP-1');
  assert.equal(hostDisplayName({ name: '  ', baseUrl: 'http://10.0.0.2:8790' }), 'http://10.0.0.2:8790');
  assert.equal(hostDisplayName({ alias: '  ', name: 'DESKTOP-1', baseUrl: 'http://10.0.0.2:8790' }), 'DESKTOP-1');
});

test('record id is the host id when known, otherwise a stable url hash', () => {
  assert.equal(hostRecordId('host-abc', 'http://10.0.0.2:8790'), 'host-abc');
  const first = hostRecordId(undefined, 'http://10.0.0.2:8790');
  const second = hostRecordId(undefined, 'http://10.0.0.2:8790');
  assert.equal(first, second);
  assert.match(first, /^url-[0-9a-f]{8}$/);
  assert.notEqual(first, hostRecordId(undefined, 'http://10.0.0.3:8790'));
});

test('token key sanitizes characters SecureStore does not accept', () => {
  assert.equal(sanitizeHostKey('host:abc/1 2'), 'host_abc_1_2');
  assert.equal(sanitizeHostKey('url-1234abcd'), 'url-1234abcd');
});

test('legacy metadata becomes one record with every origin folded in', () => {
  const record = hostRecordFromMeta({
    baseUrl: 'http://10.0.0.2:8790',
    altBaseUrl: 'http://100.64.0.2:8790',
    origins: ['http://10.0.0.2:8790', 'http://x.example:8790'],
    deviceId: 'phone',
    deviceName: '手机',
    hostId: 'h1',
    hostName: '书房电脑',
  });
  assert.equal(record.id, 'h1');
  assert.equal(record.name, '书房电脑');
  assert.deepEqual(record.origins, ['http://10.0.0.2:8790', 'http://100.64.0.2:8790', 'http://x.example:8790']);
  assert.equal(record.deviceId, 'phone');
});

test('upsert merges by host id and keeps the local alias', async () => {
  storage.clear();
  await upsertHost({ id: 'h1', hostId: 'h1', name: '旧名字', alias: '书房', baseUrl: 'http://10.0.0.2:8790', origins: ['http://10.0.0.2:8790'], deviceId: 'phone', deviceName: '手机' });
  const list = await upsertHost({ id: 'h1', hostId: 'h1', name: '新名字', baseUrl: 'http://10.0.0.9:8790', origins: ['http://10.0.0.9:8790'], deviceId: 'phone', deviceName: '手机' });
  assert.equal(list.length, 1);
  assert.equal(list[0].name, '新名字');
  assert.equal(list[0].alias, '书房');
  assert.equal(list[0].baseUrl, 'http://10.0.0.9:8790');
  assert.deepEqual(list[0].origins, ['http://10.0.0.9:8790', 'http://10.0.0.2:8790']);
});

test('a url-keyed record is upgraded to its host id instead of duplicated', async () => {
  storage.clear();
  const urlId = hostRecordId(undefined, 'http://10.0.0.2:8790');
  await upsertHost({ id: urlId, name: '电脑', alias: '书房', baseUrl: 'http://10.0.0.2:8790', origins: ['http://10.0.0.2:8790'], deviceId: 'phone', deviceName: '手机' });
  const list = await upsertHost({ id: 'h1', hostId: 'h1', name: '电脑', baseUrl: 'http://10.0.0.2:8790/', origins: ['http://10.0.0.2:8790'], deviceId: 'phone', deviceName: '手机' });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'h1');
  assert.equal(list[0].alias, '书房');
});

test('two different computers stay separate records', async () => {
  storage.clear();
  await upsertHost({ id: 'h1', hostId: 'h1', name: 'A', baseUrl: 'http://10.0.0.2:8790', origins: ['http://10.0.0.2:8790'], deviceId: 'phone', deviceName: '手机' });
  const list = await upsertHost({ id: 'h2', hostId: 'h2', name: 'B', baseUrl: 'http://10.0.0.3:8790', origins: ['http://10.0.0.3:8790'], deviceId: 'phone', deviceName: '手机' });
  assert.equal(list.length, 2);
});

test('broken rows in storage are dropped without losing the rest', async () => {
  storage.clear();
  storage.set('dshremote_hosts_v1', JSON.stringify([
    { id: 'h1', name: 'A', baseUrl: 'http://10.0.0.2:8790' },
    { id: 42, baseUrl: 'http://bad' },
    null,
    'junk',
  ]));
  const list = await loadHosts();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'h1');
  assert.equal(list[0].origins[0], 'http://10.0.0.2:8790');
  storage.set('dshremote_hosts_v1', '{"not":"an array"}');
  assert.deepEqual(await loadHosts(), []);
});

test('summaries carry online, default and active flags', () => {
  const list = summarizeHosts(
    [
      { id: 'h1', name: 'A', baseUrl: 'http://a', origins: ['http://a'], deviceId: 'p', deviceName: 'p' },
      { id: 'h2', name: 'B', alias: '书房', baseUrl: 'http://b', origins: ['http://b'], deviceId: 'p', deviceName: 'p' },
    ],
    { online: { h2: true }, defaultHostId: 'h1', activeHostId: 'h2' },
  );
  assert.equal(list[0].online, false);
  assert.equal(list[0].isDefault, true);
  assert.equal(list[0].isActive, false);
  assert.equal(list[1].online, true);
  assert.equal(list[1].isDefault, false);
  assert.equal(list[1].isActive, true);
  assert.equal(list[1].alias, '书房');
});
