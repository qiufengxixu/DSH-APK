/**
 * Unit tests for the origin race (lib/origin-race.ts).
 *
 * Run: node --test src/lib/__tests__/origin-race.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ORIGIN_HEALTH_PATH,
  ORIGIN_RACE_GRACE_MS,
  ORIGIN_RACE_TIMEOUT_MS,
  classifyOrigin,
  createOriginRace,
  isEphemeralOrigin,
  mergeOrigins,
  originRank,
  originsFromChoice,
  pruneOrigins,
  raceOrigins,
  uniqueOrigins,
} from '../origin-race.ts';

const LAN = 'http://192.168.10.40:8790';
const TS = 'http://100.100.163.121:8790';

/** A fetch that answers `ok` after `delay` ms for the given hosts. */
function fetchByDelay(behaviour: Record<string, { ok?: boolean; delay?: number } | 'hang'>) {
  const calls: string[] = [];
  const impl = (url: string) => {
    calls.push(url);
    const host = new URL(url).hostname;
    const rule = behaviour[host];
    if (rule === undefined || rule === 'hang') return new Promise<{ ok: boolean }>(() => undefined);
    return new Promise<{ ok: boolean }>((resolve) => {
      setTimeout(() => resolve({ ok: rule.ok !== false }), rule.delay ?? 0);
    });
  };
  return { impl, calls };
}

test('origins are classified so the LAN class outranks every relay', () => {
  assert.equal(classifyOrigin('http://192.168.10.40:8790'), 'lan');
  assert.equal(classifyOrigin('http://10.0.0.5:8790'), 'lan');
  assert.equal(classifyOrigin('http://172.20.1.1:8790'), 'lan');
  assert.equal(classifyOrigin('http://169.254.10.2:8790'), 'lan');
  assert.equal(classifyOrigin('http://redmond.local:8790'), 'lan');
  assert.equal(classifyOrigin('http://100.100.163.121:8790'), 'overlay');
  assert.equal(classifyOrigin('http://redmond.tail1234.ts.net:8790'), 'overlay');
  assert.equal(classifyOrigin('http://100.128.0.1:8790'), 'public', 'outside the CGNAT range is not Tailscale');
  assert.equal(classifyOrigin('http://172.32.0.1:8790'), 'public', '172.32 is not private');
  assert.equal(classifyOrigin('http://127.0.0.1:8790'), 'loopback');
  assert.equal(classifyOrigin('http://localhost:8790'), 'loopback');
  assert.equal(classifyOrigin('https://dsh.example.com'), 'public');
  assert.equal(classifyOrigin('192.168.10.40:8790'), 'lan', 'a bare host still classifies');
  assert.equal(classifyOrigin(''), 'public');

  assert.ok(originRank('lan') < originRank('overlay'));
  assert.ok(originRank('overlay') < originRank('public'));
});

test('origins are trimmed, de-duplicated and kept in order', () => {
  assert.deepEqual(uniqueOrigins([LAN + '/', LAN, '', null, undefined, TS]), [LAN, TS]);
});

test('a single origin is returned untouched without a request', async () => {
  const { impl, calls } = fetchByDelay({});
  const choice = await raceOrigins([LAN + '/'], { fetch: impl });
  assert.deepEqual(choice, { origin: LAN, kind: 'lan', ms: 0, attempts: [], probed: false });
  assert.deepEqual(calls, []);
  assert.equal(await raceOrigins([undefined, ''], { fetch: impl }), null);
});

test('a LAN answer ends the race at once, whatever the other address does', async () => {
  const { impl, calls } = fetchByDelay({ '192.168.10.40': { delay: 5 }, '100.100.163.121': 'hang' });
  const started = Date.now();
  const choice = await raceOrigins([TS, LAN], { fetch: impl, timeoutMs: 400, graceMs: 400 });
  assert.equal(choice?.origin, LAN);
  assert.equal(choice?.kind, 'lan');
  assert.equal(choice?.probed, true);
  assert.ok(Date.now() - started < 200, 'the best class does not wait for the grace window');
  assert.deepEqual(calls.sort(), [LAN + ORIGIN_HEALTH_PATH, TS + ORIGIN_HEALTH_PATH].sort());
});

test('an unreachable LAN costs nothing: a relayed answer wins back at once', async () => {
  const { impl } = fetchByDelay({ '192.168.10.40': 'hang', '100.100.163.121': { delay: 5 } });
  const started = Date.now();
  const choice = await raceOrigins([LAN, TS], { fetch: impl, timeoutMs: 1000, graceMs: 10 });
  const elapsed = Date.now() - started;
  assert.equal(choice?.origin, TS);
  assert.equal(choice?.kind, 'overlay');
  assert.ok(elapsed < 400, 'no wait for the dead LAN address: ' + elapsed + 'ms');
  assert.equal(
    choice?.attempts.some((item) => item.origin === LAN),
    false,
    'the verdict does not wait for the dead LAN probe to settle',
  );
});

test('a slightly slower LAN answer still beats a faster relay inside the window', async () => {
  const { impl } = fetchByDelay({ '192.168.10.40': { delay: 25 }, '100.100.163.121': { delay: 2 } });
  const choice = await raceOrigins([TS, LAN], { fetch: impl, timeoutMs: 500, graceMs: 80 });
  assert.equal(choice?.origin, LAN, 'bandwidth beats 20 ms of latency at home');
  assert.ok((choice?.ms ?? 0) >= 10);
});

test('a LAN answer outside the window does not win', async () => {
  // 250 ms vs a 10 ms grace: a wide margin, because the whole suite runs in
  // parallel and timer jitter of tens of milliseconds used to decide this test.
  const { impl } = fetchByDelay({ '192.168.10.40': { delay: 250 }, '100.100.163.121': { delay: 2 } });
  const choice = await raceOrigins([TS, LAN], { fetch: impl, timeoutMs: 800, graceMs: 10 });
  assert.equal(choice?.origin, TS);
});

test('nothing answering resolves null within the deadline, and a throw counts as no answer', async () => {
  const { impl } = fetchByDelay({ '192.168.10.40': 'hang', '100.100.163.121': { ok: false, delay: 1 } });
  const started = Date.now();
  assert.equal(await raceOrigins([LAN, TS], { fetch: impl, timeoutMs: 120, graceMs: 10 }), null);
  assert.ok(Date.now() - started < 600);

  const throwing = createOriginRace({
    timeoutMs: 100,
    fetch: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(await throwing.race([LAN, TS]), null);
});

test('one verdict is reused, then re-probed once it expires', async () => {
  let clock = 1_000;
  let calls = 0;
  const race = createOriginRace({
    now: () => clock,
    fetch: async (url) => {
      calls += 1;
      return { ok: new URL(url).hostname === '192.168.10.40' };
    },
  });

  const first = await race.race([LAN, TS]);
  assert.equal(first?.probed, true);
  assert.equal(calls, 2);

  const cached = await race.race([LAN + '/', TS]);
  assert.equal(cached?.origin, LAN);
  assert.equal(cached?.probed, false);
  assert.equal(calls, 2, 'the cached verdict costs no request');

  clock += 60_000;
  await race.race([LAN, TS]);
  assert.equal(calls, 4, 'an expired verdict is probed again');

  race.reset();
  await race.race([LAN, TS]);
  assert.equal(calls, 6);
});

test('originsFromChoice puts the winner first and keeps the rest', () => {
  const choice = { origin: LAN, kind: 'lan' as const, ms: 3, attempts: [], probed: true };
  assert.deepEqual(originsFromChoice([TS, LAN], choice), [LAN, TS]);
  assert.deepEqual(originsFromChoice([TS, LAN], null), [TS, LAN]);
});

test('the shipped defaults stay small enough to be invisible', () => {
  assert.equal(ORIGIN_RACE_TIMEOUT_MS, 1500);
  assert.equal(ORIGIN_RACE_GRACE_MS, 60);
});

test('mergeOrigins keeps the address in use first and de-duplicates', () => {
  // The host just advertised a public entry: it is appended after what is known.
  assert.deepEqual(mergeOrigins([LAN, TS], [TS, 'https://dsh.example.com']), [LAN, TS, 'https://dsh.example.com']);
  // Case and trailing slashes are the same address.
  assert.deepEqual(mergeOrigins([LAN], [LAN + '/', 'HTTP://192.168.10.40:8790']), [LAN]);
  assert.deepEqual(mergeOrigins([], ['a', 'A', 'b']), ['a', 'b']);
  assert.deepEqual(mergeOrigins([LAN], [undefined, null, '']), [LAN]);
});

/* ------------------------------------------- 地址清单：永久留、过期删 */

test('ephemeral tunnel domains are recognised', () => {
  assert.equal(isEphemeralOrigin('https://wives-divided-builds-jungle.trycloudflare.com'), true);
  assert.equal(isEphemeralOrigin('https://ab12-34-56.ngrok-free.app'), true);
  assert.equal(isEphemeralOrigin('https://dev.u00000.nyat.app:29191'), false);
  assert.equal(isEphemeralOrigin('http://192.168.1.4:8790'), false);
  assert.equal(isEphemeralOrigin(''), false);
});

test('pruneOrigins keeps what is permanent and drops what is stale', () => {
  const OLD_LAN = 'http://192.168.10.40:8790';
  const NEW_LAN = 'http://192.168.1.4:8790';
  const OLD_TUNNEL = 'https://difference-musicians-nicholas-se-o.trycloudflare.com';
  const FRP = 'https://dev.u00000.nyat.app:29191';
  const TAILSCALE = 'http://100.100.163.121:8790';

  const kept = pruneOrigins({
    baseUrl: NEW_LAN,
    advertised: [TAILSCALE, FRP, NEW_LAN],
    confirmed: [],
    previous: [NEW_LAN, OLD_LAN, OLD_TUNNEL, FRP, TAILSCALE],
  });
  assert.deepEqual(kept, [NEW_LAN, TAILSCALE, FRP], '旧局域网和临时隧道都消失');
});

test('a Tailscale address survives even when the host stops advertising it', () => {
  // 用户没开 Tailscale：探测不到，但它是设备级地址，留作备选。
  const TAILSCALE = 'http://100.100.163.121:8790';
  const kept = pruneOrigins({
    baseUrl: 'http://192.168.1.4:8790',
    advertised: ['http://192.168.1.4:8790'],
    previous: [TAILSCALE],
  });
  assert.deepEqual(kept, ['http://192.168.1.4:8790', TAILSCALE]);
});

test('an ephemeral tunnel the host still advertises is kept', () => {
  // 正在用快速隧道时它当然要留（否则连不上）。
  const tunnel = 'https://abc-def-ghi.trycloudflare.com';
  const kept = pruneOrigins({ baseUrl: tunnel, advertised: [tunnel], previous: [] });
  assert.deepEqual(kept, [tunnel]);
});

test('a just-confirmed address stays even if the host did not list it', () => {
  const LAN = 'http://192.168.1.4:8790';
  const kept = pruneOrigins({
    baseUrl: 'https://dev.u00000.nyat.app:29191',
    advertised: ['https://dev.u00000.nyat.app:29191'],
    confirmed: [LAN],
    previous: [],
  });
  assert.deepEqual(kept, ['https://dev.u00000.nyat.app:29191', LAN]);
});
