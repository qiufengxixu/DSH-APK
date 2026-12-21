/**
 * line-prefs.ts - 用户自己排的「线路顺序」，以及「只用某条线路」。
 *
 * 默认是 局域网 → 公网 → Tailscale（自动选最近的）。用户可以在设置里改成任意顺序、
 * 或者把某几条取消勾选（只留一条 = 只用它）。保存有两种：
 *  - 只对这一次有效：只放进内存，App 重启就回默认；
 *  - 永久有效：写 AsyncStorage（`dshremote_lines_v1`）。
 *
 * 这里只放纯逻辑和存储；「按顺序去探测」的编排在 `raceByPrefs()`，探测函数由调用方
 * 注入，所以 node --test 可以直接跑。
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import type { OriginKind } from './origin-race';

const KEY = 'dshremote_lines_v1';

/** 界面上的一行：局域网 / Tailscale / 公网。 */
export type LineKind = 'lan' | 'tailscale' | 'public';

export const LINE_KINDS: readonly LineKind[] = ['lan', 'tailscale', 'public'];

export interface LinePrefs {
  /** 启用的线路，按优先顺序；至少一条。 */
  order: LineKind[];
}

/**
 * 默认顺序：局域网 → 公网 → Tailscale。
 *
 * 为什么公网在 Tailscale 前面（用户 2026-12-05 提出）：公网入口（樱花 frp / 隧道）
 * 有个固定域名，手机随时连得上；Tailscale 需要电脑和手机两端都开着，没开时
 * 白等一次 1.2 秒的探测。想反过来就在「自定义」里把 Tailscale 挪到前面。
 */
export const DEFAULT_LINE_PREFS: LinePrefs = { order: ['lan', 'public', 'tailscale'] };

export function lineKindLabel(kind: LineKind, publicName = '公网'): string {
  if (kind === 'lan') return '局域网';
  if (kind === 'tailscale') return 'Tailscale';
  return publicName;
}

/** 「局域网 → 樱花 frp → Tailscale」 */
export function linePrefsLabel(prefs: LinePrefs | null | undefined, publicName = '公网'): string {
  const order = prefs?.order ?? DEFAULT_LINE_PREFS.order;
  return order.map((kind) => lineKindLabel(kind, publicName)).join(' → ');
}

/** 把地址分类成线路（loopback 当局域网：都是「本网」）。 */
export function lineKindOfOrigin(kind: OriginKind): LineKind {
  if (kind === 'lan' || kind === 'loopback') return 'lan';
  if (kind === 'overlay') return 'tailscale';
  return 'public';
}

/** 线路 -> 地址类别的过滤条件（给 raceByPrefs 用）。 */
export function originKindForLine(kind: LineKind): OriginKind {
  if (kind === 'lan') return 'lan';
  if (kind === 'tailscale') return 'overlay';
  return 'public';
}

/** 读进来的东西一律过一遍：丢掉未知项、去重、至少留一条。 */
export function normalizeLinePrefs(raw: unknown): LinePrefs {
  const source = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { order?: unknown }).order)
      ? ((raw as { order: unknown[] }).order)
      : [];
  const order: LineKind[] = [];
  for (const item of source) {
    if (item !== 'lan' && item !== 'tailscale' && item !== 'public') continue;
    if (order.includes(item)) continue;
    order.push(item);
  }
  return order.length > 0 ? { order } : { order: [...DEFAULT_LINE_PREFS.order] };
}

export function isDefaultLinePrefs(prefs: LinePrefs | null | undefined): boolean {
  const order = prefs?.order ?? [];
  return order.length === DEFAULT_LINE_PREFS.order.length &&
    order.every((kind, index) => kind === DEFAULT_LINE_PREFS.order[index]);
}

/** 只启用了一条 = 「只用这个线路」。 */
export function isSingleLine(prefs: LinePrefs | null | undefined): boolean {
  return (prefs?.order.length ?? 0) === 1;
}

/* ------------------------------------------------------------------ 存储 */

/** 永久保存的偏好；没有（或坏了）返回 null，调用方用默认值。 */
export async function loadLinePrefs(): Promise<LinePrefs | null> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (raw === null || raw.length === 0) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object') return null;
    return normalizeLinePrefs(parsed);
  } catch {
    return null;
  }
}

export async function saveLinePrefs(prefs: LinePrefs): Promise<void> {
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify(normalizeLinePrefs(prefs)));
  } catch {
    // 存不进去也不影响这一次：内存里的偏好还在。
  }
}

export async function clearLinePrefs(): Promise<void> {
  try {
    await AsyncStorage.removeItem(KEY);
  } catch {
    // Ignore.
  }
}

/* ---------------------------------------------------------------- 选路 */

/** 一次探测的结果；只需要知道地址（调用方拿完整结构）。 */
export interface RaceOutcome {
  origin: string;
}

export type RaceFn<T extends RaceOutcome = RaceOutcome> = (
  origins: string[],
  options?: { timeoutMs?: number },
) => Promise<T | null>;

/** 分线路探测的预算：一条线路上的地址同起同落，1.2 秒足够。 */
export const LINE_STAGE_TIMEOUT_MS = 1200;

/**
 * 按用户顺序逐条线路探测，先通先用。
 *
 * 为什么不并行再挑：并行时底层 `raceOrigins` 会在「最好的一类」应答后提前收工，
 * 用户如果把「公网」排第一、局域网排第二，可能根本等不到公网的答案。分线路串行
 * 只有一个代价：前面几条都不通时会多等 1.2 秒/条（最多 2.4 秒），而这个场景本来
 * 就要等超时。
 *
 * 不在 `prefs.order` 里的线路**完全不探测**，这就是「只用某个线路」。
 */
export async function raceByPrefs<T extends RaceOutcome>(
  origins: readonly string[],
  prefs: LinePrefs,
  race: RaceFn<T>,
  options: { timeoutMs?: number; classify: (url: string) => OriginKind } = { classify: () => 'public' },
): Promise<T | null> {
  const timeoutMs = options.timeoutMs ?? LINE_STAGE_TIMEOUT_MS;
  const order = normalizeLinePrefs(prefs).order;
  const unique: string[] = [];
  for (const raw of origins) {
    const value = (raw ?? '').trim();
    if (value.length === 0) continue;
    if (!unique.some((item) => item.toLowerCase() === value.toLowerCase())) unique.push(value);
  }
  for (const kind of order) {
    const wanted = originKindForLine(kind);
    const candidates = unique.filter((url) => {
      const classified = options.classify(url);
      // loopback 归到局域网，和 lineKindOfOrigin 保持一致。
      return classified === wanted || (wanted === 'lan' && classified === 'loopback');
    });
    if (candidates.length === 0) continue;
    const choice = await race(candidates, { timeoutMs });
    if (choice !== null) return choice;
  }
  return null;
}
