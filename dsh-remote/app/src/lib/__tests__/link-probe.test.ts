/**
 * link-probe：地址探测的三种结果（通 / 超时 / 连不上）与展示文案。
 *
 * 这些判断直接决定「设置 → 连接」里那两三行怎么写，所以用假的 fetch 跑，
 * 不需要真的网络，也不需要 React。
 *
 * Run: node --test src/lib/__tests__/link-probe.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classifyOrigin } from '../origin-race.ts';
import {
  LINK_PROBE_TIMEOUT_MS,
  addressLabel,
  probeAddress,
  probeAddresses,
  probeResultLabel,
  sortProbeResults,
} from '../link-probe.ts';

/** 一个「永远不响应」的 fetch（探测会被超时掐掉）。 */
const hanging = () => new Promise<never>(() => undefined);

test('an address that answers is ok with a measured latency', async () => {
  const result = await probeAddress('http://192.168.1.4:8790', classifyOrigin, {
    fetchImpl: async () => ({ ok: true }) as Response,
  });
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'lan');
  assert.equal(typeof result.ms, 'number');
  assert.ok(result.ms !== undefined && result.ms >= 0);
  assert.equal(result.error, undefined);
  assert.match(probeResultLabel(result), /^✓ \d+ ms$/);
});

test('a non-2xx answer counts as unreachable, not as a timeout', async () => {
  const result = await probeAddress('https://dev.u00000.nyat.app:29191', classifyOrigin, {
    fetchImpl: async () => ({ ok: false, status: 502 }) as Response,
  });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'public');
  assert.equal(result.error, 'network');
  assert.equal(probeResultLabel(result), '✗ 超时（1.5 秒）', '失败统一写超时');
});

test('a rejected request is unreachable too', async () => {
  const result = await probeAddress('http://100.100.163.121:8790', classifyOrigin, {
    fetchImpl: async () => {
      throw new Error('Network request failed');
    },
  });
  assert.equal(result.kind, 'overlay');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'network');
});

test('a silent address is cut off at the deadline and reported as 超时', async () => {
  const started = Date.now();
  const result = await probeAddress('http://192.168.1.4:8790', classifyOrigin, {
    timeoutMs: 20,
    fetchImpl: hanging as unknown as typeof fetch,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'timeout');
  assert.ok(Date.now() - started < 1000, 'the injected deadline is used');
  assert.equal(probeResultLabel(result, 20), '✗ 超时（0.0 秒）');
  assert.equal(probeResultLabel(result), '✗ 超时（1.5 秒）');
});

test('probeAddresses dedupes, keeps order and probes in parallel', async () => {
  const calls: string[] = [];
  const results = await probeAddresses(
    ['http://192.168.1.4:8790', 'http://192.168.1.4:8790/', 'https://dsh.example.com'],
    classifyOrigin,
    {
      fetchImpl: (async (input: string) => {
        calls.push(String(input));
        return { ok: true };
      }) as unknown as typeof fetch,
    },
  );
  assert.equal(calls.length, 2, 'the duplicate (with a trailing slash) is only probed once');
  assert.equal(results.length, 2);
  assert.deepEqual(results.map((item) => item.kind), ['lan', 'public']);
  assert.ok(calls.every((url) => url.endsWith('/v1/health')));
});

test('the address shown next to each row keeps host:port only', () => {
  assert.equal(addressLabel('http://192.168.1.4:8790'), '192.168.1.4:8790');
  assert.equal(addressLabel('https://dev.u00000.nyat.app:29191/'), 'dev.u00000.nyat.app:29191');
  assert.equal(addressLabel('http://100.100.163.121:8790'), '100.100.163.121:8790');
  assert.equal(addressLabel(''), '—');
  assert.equal(addressLabel(undefined), '—');
});

test('the shipped probe budget stays short enough for a settings page', () => {
  assert.equal(LINK_PROBE_TIMEOUT_MS, 1500);
});

/* --------------------------------------------- 显示顺序（方案 A：类别固定） */

test('the category order is fixed: LAN, then Tailscale, then public', () => {
  // 公网更快也不抢局域网的位置（方案 A：位置稳定 > 谁更快）。
  const results = [
    { url: 'http://192.168.1.4:8790', kind: 'lan' as const, ok: true, ms: 60 },
    { url: 'https://dev.u00000.nyat.app:29191', kind: 'public' as const, ok: true, ms: 20 },
  ];
  assert.deepEqual(sortProbeResults(results).map((row) => row.kind), ['lan', 'public']);
});

test('a category with nothing reachable sinks below every working one', () => {
  // 用户 2026-12-05 的实际网络：局域网通、公网通、Tailscale 没开。
  const results = [
    { url: 'http://100.100.163.121:8790', kind: 'overlay' as const, ok: false, error: 'timeout' as const },
    { url: 'https://dev.u00000.nyat.app:29191', kind: 'public' as const, ok: true, ms: 322 },
    { url: 'http://192.168.1.4:8790', kind: 'lan' as const, ok: true, ms: 77 },
  ];
  assert.deepEqual(
    sortProbeResults(results).map((row) => row.kind),
    ['lan', 'public', 'overlay'],
    '通的两类按固定顺序，整组不通的沉底',
  );
});

test('failures stay inside their own working category', () => {
  const results = [
    { url: 'http://192.168.10.40:8790', kind: 'lan' as const, ok: false, error: 'timeout' as const },
    { url: 'https://dev.u00000.nyat.app:29191', kind: 'public' as const, ok: true, ms: 289 },
    { url: 'http://192.168.1.4:8790', kind: 'lan' as const, ok: true, ms: 49 },
  ];
  assert.deepEqual(sortProbeResults(results).map((row) => row.url), [
    'http://192.168.1.4:8790',
    'http://192.168.10.40:8790',
    'https://dev.u00000.nyat.app:29191',
  ]);
});

test('a custom kind order is honoured (设置里的线路顺序)', () => {
  const results = [
    { url: 'http://192.168.1.4:8790', kind: 'lan' as const, ok: true, ms: 60 },
    { url: 'https://dev.u00000.nyat.app:29191', kind: 'public' as const, ok: true, ms: 20 },
  ];
  assert.deepEqual(
    sortProbeResults(results, ['public', 'lan', 'overlay']).map((row) => row.kind),
    ['public', 'lan'],
  );
});

test('within one group the faster address comes first', () => {
  const results = [
    { url: 'http://192.168.1.9:8790', kind: 'lan' as const, ok: true, ms: 90 },
    { url: 'http://192.168.1.4:8790', kind: 'lan' as const, ok: true, ms: 12 },
  ];
  assert.deepEqual(sortProbeResults(results).map((row) => row.ms), [12, 90]);
});

test('with nothing reachable the order is still stable', () => {
  const results = [
    { url: 'https://dev.u00000.nyat.app:29191', kind: 'public' as const, ok: false, error: 'network' as const },
    { url: 'http://100.100.163.121:8790', kind: 'overlay' as const, ok: false, error: 'timeout' as const },
  ];
  assert.deepEqual(sortProbeResults(results).map((row) => row.kind), ['overlay', 'public']);
  assert.deepEqual(sortProbeResults([]), []);
});
