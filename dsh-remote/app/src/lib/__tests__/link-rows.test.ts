/**
 * Unit tests for the connection card wording (lib/link.ts).
 *
 * Run: node --test src/lib/__tests__/link-rows.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { addressKind, describeLinkError, isRelayed, linkRows, routeSummary } from '../link.ts';
import { classifyOrigin } from '../origin-race.ts';
import type { LinkInfo } from '../types.ts';

const LAN = 'http://192.168.10.40:8790';
const TS = 'http://100.100.163.121:8790';
const PUBLIC = 'https://dsh.example.com';

function link(overrides: Partial<LinkInfo> = {}): LinkInfo {
  return {
    address: '100.64.0.10',
    via: 'tailscale',
    direct: true,
    endpoint: '192.168.10.57:41641',
    relay: null,
    relayName: null,
    peer: { name: 'pixel-9', os: 'android', online: true, lastSeen: null },
    tailscaleAvailable: true,
    checkedAt: 1,
    ...overrides,
  };
}

test('the connection state never takes a row of its own in the card', () => {
  // The status is shown in the connection badge above the card; every state
  // starts the card with 线路.
  for (const input of [
    { baseUrl: TS, status: 'connecting' as const },
    { baseUrl: TS, status: 'error' as const, error: '电脑没有响应' },
    { baseUrl: TS, status: 'idle' as const },
    { baseUrl: LAN, status: 'connected' as const },
  ]) {
    assert.equal(linkRows(input)[0]?.label, '线路');
    assert.equal(linkRows(input).some((row) => row.label === '状态'), false);
  }
});

test('the route summary names the transport and the relay', () => {
  assert.equal(routeSummary({ baseUrl: LAN }), '局域网直连');
  assert.equal(routeSummary({ baseUrl: 'http://127.0.0.1:8790' }), '本机');
  assert.equal(routeSummary({ baseUrl: PUBLIC }), '公网', 'an unknown public domain stays 公网');
  assert.equal(routeSummary({ baseUrl: 'https://dev.u00000.nyat.app:29191' }), '樱花 frp', 'a known tunnel names the service');
  assert.equal(routeSummary({ baseUrl: 'https://abc.trycloudflare.com' }), 'Cloudflare 隧道');
  assert.equal(routeSummary({ baseUrl: TS }), 'Tailscale', 'nothing known yet');
  assert.equal(routeSummary({ baseUrl: TS, link: link() }), 'Tailscale（直连）');
  assert.equal(
    routeSummary({ baseUrl: TS, link: link({ direct: false, relay: 'tok', relayName: '东京', endpoint: null }) }),
    'Tailscale（中继 · 东京）',
  );
  assert.equal(
    routeSummary({ baseUrl: TS, link: link({ direct: null, tailscaleAvailable: false, error: 'not-installed' }) }),
    'Tailscale（读不到路径）',
  );
  assert.equal(routeSummary({ baseUrl: 'http://100.100.163.121:8790', link: link({ via: 'lan' }) }),
    'Tailscale', 'a link describing another transport is ignored');
});

test('a direct path lists the endpoint, a relayed one names the region', () => {
  const direct = linkRows({ baseUrl: TS, originMs: 23, link: link() });
  // 延迟不再单列一行（0.4.31：改由「地址探测」每条地址带毫秒）。
  assert.deepEqual(direct.map((row) => row.label), ['线路', 'Tailscale·当前', '对端设备', '直连端点']);
  assert.equal(direct[1]?.value, '100.100.163.121:8790');
  assert.equal(direct[2]?.value, 'pixel-9 · Android · 在线');
  assert.equal(direct[3]?.value, '192.168.10.57:41641');

  const relayed = linkRows({
    baseUrl: TS,
    altBaseUrl: LAN,
    link: link({ direct: false, relay: 'tok', relayName: '东京', endpoint: null }),
  });
  assert.deepEqual(relayed.map((row) => row.label), ['线路', 'Tailscale·当前', '局域网', '对端设备', '中继站点']);
  assert.equal(relayed[0]?.value, 'Tailscale（中继 · 东京）');
  assert.equal(relayed[2]?.value, '192.168.10.40:8790');
  assert.equal(relayed[4]?.value, '东京（tok）');
});

test('a LAN connection needs no Tailscale detail', () => {
  const rows = linkRows({ baseUrl: LAN, originMs: 2 });
  assert.deepEqual(rows, [
    { label: '线路', value: '局域网直连' },
    { label: '局域网·当前', value: '192.168.10.40:8790', address: true },
  ]);
});

test('a public address row is named after the tunnel service', () => {
  const rows = linkRows({ baseUrl: 'https://dev.u00000.nyat.app:29191' });
  assert.deepEqual(rows, [
    { label: '线路', value: '樱花 frp' },
    { label: '樱花 frp·当前', value: 'dev.u00000.nyat.app:29191', address: true },
  ]);
});

test('a host that cannot read its own path says why', () => {
  const rows = linkRows({
    baseUrl: TS,
    link: link({ direct: null, endpoint: null, relay: null, relayName: null, peer: null, tailscaleAvailable: false, error: 'not-installed' }),
  });
  assert.equal(rows.at(-1)?.label, '路径探测');
  assert.equal(rows.at(-1)?.value, '电脑上没有 tailscale 命令');
  assert.equal(describeLinkError(undefined), '读不到');
  assert.equal(describeLinkError('timeout'), 'tailscale 命令超时');
  assert.equal(describeLinkError('exec-failed'), 'tailscale 命令执行失败');
});

test('an offline peer and a relay-only peer degrade without throwing', () => {
  const rows = linkRows({
    baseUrl: TS,
    link: link({ direct: null, endpoint: null, relay: 'tok', relayName: '东京', peer: { name: 'Pixel 9', os: null, online: false, lastSeen: null } }),
  });
  assert.equal(rows.find((row) => row.label === '对端设备')?.value, 'Pixel 9 · 离线');
  assert.equal(rows.some((row) => row.label === '中继站点' || row.label === '直连端点'), false,
    'unknown path claims neither');
});

test('isRelayed marks only the slow path', () => {
  assert.equal(isRelayed(undefined), false);
  assert.equal(isRelayed(link({ direct: true })), false);
  assert.equal(isRelayed(link({ direct: null })), false);
  assert.equal(isRelayed(link({ direct: false, relay: 'tok' })), true);
  assert.equal(isRelayed(link({ via: 'lan', direct: false })), false, 'LAN never relays');
});

test('the local address classifier agrees with origin-race', () => {
  const addresses = [
    LAN,
    TS,
    PUBLIC,
    'http://127.0.0.1:8790',
    'http://localhost:8790',
    'http://10.2.3.4:8790',
    'http://172.20.0.9:8790',
    'http://172.32.0.1:8790',
    'http://100.128.0.1:8790',
    'https://redmond.tail1234.ts.net',
    '',
    '192.168.10.40:8790',
  ];
  for (const address of addresses) {
    assert.equal(addressKind(address), classifyOrigin(address), address);
  }
});

test('each remembered address is listed by kind, with the active one marked', () => {
  const rows = linkRows({
    baseUrl: LAN,
    altBaseUrl: TS,
    origins: [LAN, TS, PUBLIC],
    status: 'connected',
  });
  assert.equal(rows.find((row) => row.label === '局域网·当前')?.value, '192.168.10.40:8790');
  assert.equal(rows.find((row) => row.label === 'Tailscale')?.value, '100.100.163.121:8790');
  assert.equal(rows.find((row) => row.label === '公网')?.value, 'dsh.example.com');
  // 地址行都带 address 标记（界面据此补探测结果）。
  assert.equal(rows.filter((row) => row.address === true).length, 3);
  // The old "地址 / 备用地址" wording is gone.
  assert.equal(rows.some((row) => row.label === '地址' || row.label === '备用地址'), false);
});

test('two addresses of the same kind get a counter, one address stays plain', () => {
  const rows = linkRows({ baseUrl: LAN, origins: [LAN, 'http://192.168.1.5:8790'], status: 'connected' });
  const labels = rows
    .filter((row) => row.address === true)
    .map((row) => row.label);
  assert.deepEqual(labels, ['局域网·当前', '局域网 2']);

  const single = linkRows({ baseUrl: LAN, altBaseUrl: LAN, origins: [LAN], status: 'connected' });
  assert.deepEqual(
    single
      .filter((row) => row.address === true)
      .map((row) => row.label),
    ['局域网·当前'],
  );
});
