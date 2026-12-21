/**
 * link-probe.ts - 「这个地址现在通不通」。
 *
 * 为什么需要它：App 平时只会静默退回公网，用户看到「线路：公网」却不知道为什么，
 * 而这多半是局域网地址被防火墙挡了、路由器开了 AP 隔离、或者地址已经过期。
 * 这里对每个已知地址打一次 `/v1/health`（不需要 token），把结果和耗时/失败原因
 * 直接摆出来。
 *
 * 纯 fetch + 注入，方便单测（见 link-probe.test.ts）；不 import React Native。
 */

import type { OriginKind } from './origin-race';

/** 一个地址的探测结果。 */
export interface ProbeResult {
  url: string;
  /** 地址类别，用来分组显示（局域网 / Tailscale / 公网…）。 */
  kind: OriginKind;
  ok: boolean;
  /** 成功时的往返毫秒数。 */
  ms?: number;
  /** 失败原因：超时还是连不上（文案在界面上给）。 */
  error?: 'timeout' | 'network';
}

export const LINK_PROBE_PATH = '/v1/health';
/** 探测预算：和登录时的选路探测同量级，局域网应答是毫秒级。 */
export const LINK_PROBE_TIMEOUT_MS = 1500;

export interface ProbeOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function joinHealth(url: string): string {
  return url.replace(/\/+$/, '') + LINK_PROBE_PATH;
}

/**
 * 探测一个地址。永远 resolve（不抛错），失败原因放在 `error` 里。
 *
 * 超时用 AbortController 掐掉：一个不响应的局域网地址会让界面卡 1.5 秒，
 * 但这比「永远转圈」好，而且并行探测下总耗时就是 1.5 秒。
 */
export async function probeAddress(
  url: string,
  classify: (value: string) => OriginKind,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const value = (url ?? '').trim();
  const kind = classify(value);
  if (value.length === 0) return { url: value, kind, ok: false, error: 'network' };
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? LINK_PROBE_TIMEOUT_MS;
  const controller = new AbortController();
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('timeout');
    }, timeoutMs);
  });
  try {
    const request = Promise.resolve()
      .then(() => fetchImpl(joinHealth(value), { method: 'GET', signal: controller.signal }))
      .then(
        (response) => (response?.ok === true ? ('ok' as const) : ('network' as const)),
        () => ('network' as const),
      );
    const outcome = await Promise.race([request, expired]);
    const ms = Date.now() - started;
    if (outcome === 'ok') return { url: value, kind, ok: true, ms };
    return { url: value, kind, ok: false, error: outcome };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 并行探测一批地址（去重，保持传入顺序）。 */
export async function probeAddresses(
  urls: readonly string[],
  classify: (value: string) => OriginKind,
  options: ProbeOptions = {},
): Promise<ProbeResult[]> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    const value = (url ?? '').trim();
    if (value.length === 0) continue;
    // 尾斜杠不是另一个地址：探测都打在 `/v1/health` 上。
    const key = value.replace(/\/+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(value);
  }
  return Promise.all(unique.map((url) => probeAddress(url, classify, options)));
}

/** 本次 App 运行里测过的结果：signature -> 结果。 */
const session = new Map<string, ProbeResult[]>();

/** 这批地址这次启动是不是已经测过了（有就返回结果，没有返回 null）。 */
export function cachedProbe(signature: string): ProbeResult[] | null {
  return session.get(signature) ?? null;
}

/** 忘掉这批地址的结果（「重新探测」用）。 */
export function forgetProbe(signature: string): void {
  session.delete(signature);
}

/** 测试用：清空整个会话缓存。 */
export function resetProbeSession(): void {
  session.clear();
}

/**
 * 「每次开 App 只测一次」的探测入口。
 *
 * 结果按地址集合缓存到进程结束：来回进出设置页、下拉刷新都不会再发请求；
 * 想重测就 `forgetProbe()` 之后再调一次（界面上的「重新探测」按钮）。
 */
export async function probeOnce(
  urls: readonly string[],
  classify: (value: string) => OriginKind,
  options: ProbeOptions = {},
): Promise<ProbeResult[]> {
  const signature = urls.map((url) => (url ?? '').trim()).filter(Boolean).join('|');
  if (signature.length === 0) return [];
  const hit = session.get(signature);
  if (hit !== undefined) return hit;
  const found = await probeAddresses(urls, classify, options);
  session.set(signature, found);
  return found;
}

/**
 * 一行结果的可读文案：「✓ 38 ms」 / 「✗ 超时（1.5 秒）」。
 *
 * 失败一律写「超时」（用户 2026-12-05 要求统一文案）：内部仍然区分
 * `timeout` 与 `network`（排查时有用），但界面上不再出现两种说法。
 */
export function probeResultLabel(result: ProbeResult, timeoutMs = LINK_PROBE_TIMEOUT_MS): string {
  if (result.ok) return '✓ ' + (result.ms ?? 0) + ' ms';
  return '✗ 超时（' + (timeoutMs / 1000).toFixed(1) + ' 秒）';
}

/** 「http://192.168.1.4:8790/」 -> 「192.168.1.4:8790」。 */
export function addressLabel(url: string | null | undefined): string {
  const value = (url ?? '').trim();
  if (value.length === 0) return '—';
  return value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/.*$/, '');
}

/** 默认的类别顺序（用户 2026-12-05 选定的「方案 A」）：局域网 → Tailscale → 公网。 */
export const PROBE_KIND_ORDER: readonly OriginKind[] = ['lan', 'overlay', 'public', 'loopback'];

/**
 * 探测结果的显示顺序（方案 A）。
 *
 * 规则（用户 2026-12-05 拍板）：
 *  1. **类别顺序固定**：局域网 → Tailscale → 公网（调用方可以传自己排的顺序，
 *     例如设置里的「线路顺序」）；
 *  2. 同一类别里按速度从快到慢；
 *  3. **整组都不通的类别统一沉到最后**（不占着前面的位置），互相之间仍按类别顺序。
 *
 * 为什么不再「哪类最快哪类整组置顶」：那样网络稍一变，三行的位置就整体翻动，
 * 看着很乱。类别固定之后，只有同类内部偶尔换位，位置基本可预期。
 */
export function sortProbeResults(
  results: readonly ProbeResult[],
  kinds: readonly OriginKind[] = PROBE_KIND_ORDER,
): ProbeResult[] {
  const priority = (kind: OriginKind): number => {
    const index = kinds.indexOf(kind);
    return index < 0 ? kinds.length + 1 : index;
  };
  const groups = new Map<OriginKind, ProbeResult[]>();
  for (const result of results) {
    const list = groups.get(result.kind) ?? [];
    list.push(result);
    groups.set(result.kind, list);
  }
  const fastest = (list: readonly ProbeResult[]): number => {
    let value = Number.POSITIVE_INFINITY;
    for (const item of list) {
      if (item.ok && typeof item.ms === 'number' && item.ms < value) value = item.ms;
    }
    return value;
  };
  const ordered = [...groups.entries()].sort((left, right) => {
    const leftAlive = Number.isFinite(fastest(left[1]));
    const rightAlive = Number.isFinite(fastest(right[1]));
    // 1) 有响应的类别在前（整组不通的沉底）
    if (leftAlive !== rightAlive) return leftAlive ? -1 : 1;
    // 2) 都通 / 都不通时，按固定的类别顺序
    const diff = priority(left[0]) - priority(right[0]);
    if (diff !== 0) return diff;
    return left[0].localeCompare(right[0]);
  });
  const out: ProbeResult[] = [];
  for (const [, list] of ordered) {
    out.push(
      ...[...list].sort((left, right) => {
        // 组内：通的在前、按速度；不通的按地址排，保持稳定。
        if (left.ok !== right.ok) return left.ok ? -1 : 1;
        if (left.ok && right.ok) return (left.ms ?? 0) - (right.ms ?? 0);
        return left.url.localeCompare(right.url);
      }),
    );
  }
  return out;
}
