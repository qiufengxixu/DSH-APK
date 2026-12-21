/**
 * Settings → 重启电脑端 DSH: the client call and the button wiring.
 *
 * Run: node --test src/lib/__tests__/host-restart.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { sourceLoader } from './load-source.mjs';
import { wrapE2E } from './e2e-host.mjs';

const { RemoteClient } = sourceLoader()('client');

const here = dirname(fileURLToPath(import.meta.url));
const settingsSource = readFileSync(resolve(here, '../../app/settings.tsx'), 'utf8');

test('restartHost posts to /v1/host/restart with the device token', async () => {
  let seen;
  const inner = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ ok: true, pending: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const client = new RemoteClient({
    baseUrl: 'http://192.168.10.40:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: wrapE2E(inner, { token: 'device-token' }),
  });
  const result = await client.restartHost();
  assert.equal(seen.url, 'http://192.168.10.40:8790/v1/host/restart');
  assert.equal(seen.init.method, 'POST');
  assert.deepEqual(JSON.parse(seen.init.body), {});
  assert.deepEqual(result, { ok: true, pending: false });
});

test('shutdownHost posts /v1/host/shutdown with confirm: true', async () => {
  let seen;
  const inner = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ ok: true, pending: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const client = new RemoteClient({
    baseUrl: 'http://192.168.10.40:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: wrapE2E(inner, { token: 'device-token' }),
  });
  const result = await client.shutdownHost();
  assert.equal(seen.url, 'http://192.168.10.40:8790/v1/host/shutdown');
  assert.equal(seen.init.method, 'POST');
  assert.deepEqual(JSON.parse(seen.init.body), { confirm: true });
  assert.deepEqual(result, { ok: true, pending: false });
});

test('rebootHost posts /v1/host/reboot with confirm: true', async () => {
  let seen;
  const inner = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ ok: true, pending: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const client = new RemoteClient({
    baseUrl: 'http://192.168.10.40:8790',
    token: 'device-token',
    deviceId: 'device-1',
    fetchImpl: wrapE2E(inner, { token: 'device-token' }),
  });
  const result = await client.rebootHost();
  assert.equal(seen.url, 'http://192.168.10.40:8790/v1/host/reboot');
  assert.equal(seen.init.method, 'POST');
  assert.deepEqual(JSON.parse(seen.init.body), { confirm: true });
  assert.deepEqual(result, { ok: true, pending: false });
});

test('settings only offers the restart button when the host advertises it', () => {
  assert.match(settingsSource, /host\?\.capabilities\?\.restart === true/);
  assert.match(settingsSource, /actions\.restartHost\(\)/);
  assert.match(settingsSource, /重启 DSH/);
  assert.match(settingsSource, /Alert\.alert\('重启 DSH'/);
  assert.match(settingsSource, /正在运行的任务会中断/);
  assert.match(settingsSource, /restarting \? '重启中…' : '重启 DSH'/);
});

test('the restart status line is gone and the buttons sit in three rows', () => {
  assert.equal(settingsSource.includes('电脑端已重新连上'), false);
  assert.equal(settingsSource.includes('restartNote'), false);
  assert.match(settingsSource, /host\?\.capabilities\?\.shutdown === true/);
  assert.match(settingsSource, /host\?\.capabilities\?\.reboot === true/);
  assert.match(settingsSource, /actions\.shutdownHost\(\)/);
  assert.match(settingsSource, /actions\.rebootHost\(\)/);
  assert.match(settingsSource, /Alert\.alert\('关闭电脑'/);
  assert.match(settingsSource, /Alert\.alert\('重启电脑'/);
  assert.match(settingsSource, /\{shuttingDown \? '关机中…' : '关闭电脑'\}/);
  assert.match(settingsSource, /\{rebooting \? '重启中…' : '重启电脑'\}/);
  const card = settingsSource.slice(settingsSource.indexOf('title="连接操作"'));
  const rePairAt = card.indexOf('重新配对');
  const disconnectAt = card.indexOf('断开连接');
  const restartAt = card.indexOf('重启 DSH');
  const quitAt = card.indexOf('退出应用');
  const shutdownAt = card.indexOf('关闭电脑');
  const rebootAt = card.indexOf('重启电脑');
  assert.ok(rePairAt >= 0 && disconnectAt > rePairAt, 'row 1: re-pair then disconnect');
  assert.ok(restartAt > disconnectAt && quitAt > restartAt, 'row 2: restart then quit');
  assert.ok(rebootAt > quitAt && shutdownAt > rebootAt, 'row 3: reboot the computer then shut it down');
});

test('the connecting status lives in the badge line, not in the card', () => {
  const badge = readFileSync(resolve(here, '../../components/common/connection-badge.tsx'), 'utf8');
  const link = readFileSync(resolve(here, '../../lib/link.ts'), 'utf8');
  assert.match(badge, /connecting: '正在连接电脑…'/);
  assert.equal(link.includes("label: '状态'"), false);
});
