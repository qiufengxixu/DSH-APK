/**
 * Unit tests for the LAN download fast path (lib/download-route.ts).
 *
 * Run: node --test src/lib/__tests__/download-route.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ALT_HEALTH_PATH,
  ALT_PROBE_TIMEOUT_MS,
  ALT_PROBE_TTL_MS,
  classifyRoute,
  createAltProbe,
  isHostOrigin,
  shortRouteLabel,
  preferAlt,
  resolveDownloadRoute,
  rewriteToAlt,
} from '../download-route.ts';
import { classifyOrigin, originRank } from '../origin-race.ts';

const BASE = 'http://100.101.102.103:8790';
const ALT = 'http://192.168.10.40:8790';

test('a host-origin URL moves onto the alternate origin, path and query kept', () => {
  const url = BASE + '/v1/sessions/abc/file?format=bytes&path=work%2Fbig.zip';
  assert.equal(
    rewriteToAlt(url, BASE, ALT),
    ALT + '/v1/sessions/abc/file?format=bytes&path=work%2Fbig.zip',
  );
  assert.equal(rewriteToAlt(BASE + '/v1/health', BASE + '/', ALT + '/'), ALT + '/v1/health', 'trailing slashes are ignored');
  assert.equal(rewriteToAlt(BASE + '/f#part', BASE, ALT), ALT + '/f#part', 'the fragment survives');
});

test('third-party, protocol-relative and foreign URLs are never rewritten', () => {
  const thirdParty = 'https://huggingface.co/models/x/resolve/main/model.gguf';
  assert.equal(rewriteToAlt(thirdParty, BASE, ALT), thirdParty);
  assert.equal(rewriteToAlt('https://cdn.example.com/a.png', BASE, ALT), 'https://cdn.example.com/a.png');
  assert.equal(rewriteToAlt('//host/a.png', BASE, ALT), '//host/a.png');
  // A tailscale origin that only shares a prefix is a different origin.
  assert.equal(rewriteToAlt('http://100.101.102.103:87900/v1/x', BASE, ALT), 'http://100.101.102.103:87900/v1/x');
  assert.equal(isHostOrigin('http://100.101.102.103:87900/v1/x', BASE), false);
});

test('a missing or identical alternate leaves the URL untouched', () => {
  const url = BASE + '/v1/x';
  assert.equal(rewriteToAlt(url, BASE, undefined), url);
  assert.equal(rewriteToAlt(url, BASE, ''), url);
  assert.equal(rewriteToAlt(url, BASE, BASE), url);
  assert.equal(rewriteToAlt(url, BASE, BASE + '/'), url);
  assert.equal(rewriteToAlt(url, undefined, ALT), url);
  assert.equal(rewriteToAlt('', BASE, ALT), '');
});

test('the probe answers 200 as reachable and caches the answer', async () => {
  const calls: string[] = [];
  let clock = 1_000;
  const probe = createAltProbe({
    now: () => clock,
    fetch: async (url) => {
      calls.push(url);
      return { ok: true };
    },
  });

  assert.equal(await probe.probe(ALT), true);
  assert.deepEqual(calls, [ALT + ALT_HEALTH_PATH], 'one GET to the host health endpoint');

  clock += ALT_PROBE_TTL_MS - 1;
  assert.equal(await probe.probe(ALT), true);
  assert.equal(calls.length, 1, 'the cached hit does not re-probe');

  clock += 2;
  assert.equal(await probe.probe(ALT), true);
  assert.equal(calls.length, 2, 'an expired answer is probed again');

  probe.reset();
  await probe.probe(ALT);
  assert.equal(calls.length, 3, 'reset forgets the cached answer');
});

test('a non-200 or a throwing fetch counts as remote and is cached too', async () => {
  let status = 500;
  let calls = 0;
  const probe = createAltProbe({
    fetch: async () => {
      calls += 1;
      return { ok: false, status };
    },
  });
  assert.equal(await probe.probe(ALT), false);
  assert.equal(await probe.probe(ALT), false);
  assert.equal(calls, 1, 'a failed probe is cached as well');

  let throws = 0;
  const offline = createAltProbe({
    fetch: async () => {
      throws += 1;
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(await offline.probe(ALT), false);
  assert.equal(await offline.probe(ALT), false);
  assert.equal(throws, 1);
  status = 200;
  assert.equal(await probe.probe(ALT + '/'), false, 'the trailing slash is the same origin');
});

test('a probe that never answers times out as remote instead of hanging', async () => {
  const probe = createAltProbe({
    timeoutMs: 10,
    fetch: () => new Promise(() => undefined),
  });
  const started = Date.now();
  assert.equal(await probe.probe(ALT), false);
  assert.ok(Date.now() - started < ALT_PROBE_TIMEOUT_MS, 'the deadline is the injected one');
  assert.equal(ALT_PROBE_TIMEOUT_MS, 1200, 'the shipped deadline');
});

test('resolveDownloadRoute rewrites only when the probe answers', async () => {
  const url = BASE + '/v1/sessions/s1/file?format=bytes&path=a.bin';
  const reachable = createAltProbe({ fetch: async () => ({ ok: true }) });
  assert.deepEqual(await resolveDownloadRoute(url, BASE, ALT, reachable), {
    url: ALT + '/v1/sessions/s1/file?format=bytes&path=a.bin',
    route: 'lan',
    label: '局域网直连',
  });

  const unreachable = createAltProbe({ fetch: async () => ({ ok: false, status: 502 }) });
  assert.deepEqual(await resolveDownloadRoute(url, BASE, ALT, unreachable), { url, route: 'tailscale', label: 'Tailscale' });

  const thirdParty = 'https://huggingface.co/x.bin';
  assert.deepEqual(await resolveDownloadRoute(thirdParty, BASE, ALT, reachable), { url: thirdParty });

  const noAlt = BASE + '/v1/x';
  assert.deepEqual(await resolveDownloadRoute(noAlt, BASE, undefined, reachable), { url: noAlt, route: 'tailscale', label: 'Tailscale' });
});

test('a slower alternate never replaces an already-better origin', async () => {
  // The store prefers the LAN address, so the alternate is the relay: rewriting
  // a save onto it would undo the fast path instead of adding one.
  const lan = 'http://192.168.10.40:8790';
  const relay = 'http://100.100.163.121:8790';
  const url = lan + '/v1/sessions/s1/file?format=bytes&path=a.bin';
  let calls = 0;
  const probe = createAltProbe({ fetch: async () => { calls += 1; return { ok: true }; } });
  assert.deepEqual(await resolveDownloadRoute(url, lan, relay, probe), { url, route: 'lan', label: '局域网直连' });
  assert.equal(calls, 0, 'no probe for an address that cannot be faster');
});

test('the local link ranking agrees with the origin classifier', () => {  // download-route keeps its own copy so it stays import-free; comparing every
  // pair makes sure the copy cannot silently drift away from origin-race.
  const addresses = [
    'http://192.168.10.40:8790',
    'http://10.2.3.4:8790',
    'http://172.20.0.9:8790',
    'http://100.100.163.121:8790',
    'http://127.0.0.1:8790',
    'http://localhost:8790',
    'https://dsh.example.com',
    'http://172.32.0.1:8790',
  ];
  for (const a of addresses) {
    for (const b of addresses) {
      if (a === b) continue;
      // preferAlt(b, a) answers "is a a better link than b?".
      const closer = originRank(classifyOrigin(a)) < originRank(classifyOrigin(b));
      assert.equal(preferAlt(b, a), closer, a + ' vs ' + b);
    }
  }
  assert.equal(preferAlt('http://192.168.10.40:8790', undefined), false, 'a missing alternate is never better');
});

test('resolveDownloadRoute survives a probe that throws', async () => {  const url = BASE + '/v1/x';
  const broken = {
    probe: async () => {
      throw new Error('boom');
    },
    reset: () => undefined,
  };
  assert.deepEqual(await resolveDownloadRoute(url, BASE, ALT, broken), { url, route: 'tailscale', label: 'Tailscale' });
});

test('the progress pill uses a short name that leaves room for the file name', () => {
  assert.equal(shortRouteLabel('lan'), '局域网', '设置页仍是「局域网直连」，卡片里省两个字');
  assert.equal(shortRouteLabel('tailscale'), 'Tailscale');
  assert.equal(shortRouteLabel('public', '樱花 frp'), '樱花 frp');
  assert.equal(shortRouteLabel('public', 'Cloudflare 隧道'), 'CF 隧道');
  assert.equal(shortRouteLabel('public', 'localhost.run'), 'localhost');
  assert.equal(shortRouteLabel('public', 'ngrok'), 'ngrok');
  assert.equal(shortRouteLabel('public', '自己的域名.example'), '自己的域名.example', '认不出就照抄，不猜');
  assert.equal(shortRouteLabel('public'), '公网', '没有全名时退回「公网」');
});

test('classifyRoute names the three connection types the UI shows', () => {
  // 局域网：私有地址、IPv6 本地、.local
  assert.equal(classifyRoute('http://192.168.10.40:8790'), 'lan');
  assert.equal(classifyRoute('http://10.2.3.4:8790'), 'lan');
  assert.equal(classifyRoute('http://172.20.0.9:8790'), 'lan');
  assert.equal(classifyRoute('http://127.0.0.1:8790'), 'lan');
  assert.equal(classifyRoute('http://macbook.local:8790'), 'lan');
  assert.equal(classifyRoute('http://[fd00::1]:8790'), 'lan');
  // Tailscale：100.64/10 与 *.ts.net
  assert.equal(classifyRoute('http://100.100.163.121:8790'), 'tailscale');
  assert.equal(classifyRoute('http://phone.tailnet-abc.ts.net:8790'), 'tailscale');
  // 公网：樱花 frp 的域名、Cloudflare 隧道、自己的域名都算
  assert.equal(classifyRoute('https://dev.u00000.nyat.app:29191'), 'public');
  assert.equal(classifyRoute('https://wives-divided-builds-jungle.trycloudflare.com'), 'public');
  assert.equal(classifyRoute('http://172.32.0.1:8790'), 'public', '172.32 is outside 172.16/12');
  assert.equal(classifyRoute(''), 'public');
});
