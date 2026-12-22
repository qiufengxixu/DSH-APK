/**
 * archive-limit.ts - 离线档案的「总量上限」由用户自己定（默认 200 MB）。
 *
 * 以前的 200 MB 写死在 archive-format.ts 里。用户 2026-12-05 要求可改，
 * 于是上限存到 AsyncStorage（`dshremote_archive_limit_v1`），运行时读内存缓存。
 *
 * 0.4.70：档位往上加到 8 GB，并且多一个「自定义…」（0.05 ～ 32 GB）——用户
 * 2026-12-10：「对话保存上限能不能改成自定义的，或者把上限再拉高，2g 太少了」。
 *
 * 说明：单条对话**没有单独的存储上限**（0.4.45 起），它能下多少只看总量还剩多少；
 * `ARCHIVE_SESSION_LIMIT` 现在只是 `fetchSnapshot` 的默认预算。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { ARCHIVE_TOTAL_LIMIT } from './archive-format';
import { getActiveHostKey, hostScopedKey, sanitizeHostScope } from './host-scope';

/** 旧版所有电脑共用的 key：只用于一次性迁移到当前电脑。 */
const LEGACY_KEY = 'dshremote_archive_limit_v1';
const KEY_PREFIX = 'dshremote_archive_limit_v2';
const MB = 1024 * 1024;

/**
 * 设置页给的档位（MB）。
 *
 * 默认 200 MB（`ARCHIVE_TOTAL_LIMIT`），选了档位或自定义之后就按用户的来、并记住
 * （0.4.73 去掉了 16 GB / 32 GB 两档：用户 2026-12-10「感觉没什么必要」，
 * 真要大就用「自定义…」或「无上限」）。
 */
export const ARCHIVE_LIMIT_CHOICES_MB = [200, 500, 1024, 2048, 4096, 8192] as const;

/** 允许的最小值（MB）。 */
export const ARCHIVE_LIMIT_MIN_MB = 50;

/** 「无上限」的表示：Infinity 让所有 `bytes >= limit` 的判断自然失效。 */
export const ARCHIVE_LIMIT_UNLIMITED = Number.POSITIVE_INFINITY;

/**
 * 自定义输入的实际边界：`Number.MAX_SAFE_INTEGER` 字节（约 8191 TB）。
 *
 * 不是产品限制，是 JS 数字的精确上限——再大就连 `bytes + item.bytes` 都不再准确。
 * 用户填到这个量级之前，先被手机存储撑爆。
 */
export const ARCHIVE_LIMIT_MAX_BYTES = Number.MAX_SAFE_INTEGER;

/** 每台电脑各有一份上限（用户 2026-12-22：设置必须按电脑分开存）。 */
const caches = new Map<string, number>();

function keyOf(hostKey?: string): string {
  return hostScopedKey(KEY_PREFIX, hostKey ?? getActiveHostKey());
}

/** 这个字节数可以吗：正数、≥50 MB、≤ 安全整数；Infinity 也算（无上限）。 */
export function isArchiveLimitBytes(bytes: unknown): boolean {
  if (bytes === ARCHIVE_LIMIT_UNLIMITED) return true;
  return (
    typeof bytes === 'number' &&
    Number.isFinite(bytes) &&
    bytes >= ARCHIVE_LIMIT_MIN_MB * MB &&
    bytes <= ARCHIVE_LIMIT_MAX_BYTES
  );
}

/** 随意输入 -> 合法的字节上限（不合法就用默认 200 MB，绝不抛错）。 */
export function normalizeArchiveLimit(value: unknown): number {
  if (value === ARCHIVE_LIMIT_UNLIMITED) return ARCHIVE_LIMIT_UNLIMITED;
  const bytes = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : NaN;
  if (!isArchiveLimitBytes(bytes)) return ARCHIVE_TOTAL_LIMIT;
  return bytes;
}

/**
 * 「自定义」输入框里的 GB 文本 -> 字节上限（0.4.70，0.4.71 起上不封顶）。
 *
 * 认：`3`、`3.5`、` 3.5 GB `、`3,5`（中文逗号的小数点）、`4000`（4 TB 也收）。
 * 只拦「认不出」和「小于 50 MB」；超过 JS 安全整数的量级才拒绝。
 * 认不出时返回 undefined —— 界面据此把保存按钮留成不可用，而不是悄悄改成默认值。
 */
export function archiveLimitFromGbInput(text: string): number | undefined {
  const raw = String(text ?? '')
    .replace(/\s+/g, '')
    .replace(/[，,]/g, '.')
    .replace(/(gb|g|吉|千兆)$/i, '');
  if (raw.length === 0) return undefined;
  if (!/^\d*\.?\d+$/.test(raw)) return undefined;
  const gb = Number(raw);
  if (!Number.isFinite(gb) || gb <= 0) return undefined;
  const bytes = Math.round(gb * 1024 * MB);
  if (!Number.isFinite(bytes)) return ARCHIVE_LIMIT_UNLIMITED;
  return isArchiveLimitBytes(bytes) ? bytes : undefined;
}

/** 字节上限 -> 输入框里的 GB 文本（`2` / `3.5` / `0.2`）；无上限时留空。 */
export function archiveLimitGbText(bytes: number): string {
  if (bytes === ARCHIVE_LIMIT_UNLIMITED) return '';
  const value = normalizeArchiveLimit(bytes) / (1024 * MB);
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

/** 当前生效的总量上限（字节）。同步，给 planAppend 用。 */
export function archiveTotalLimit(hostKey?: string): number {
  const scope = sanitizeHostScope(hostKey ?? getActiveHostKey());
  return caches.get(scope) ?? ARCHIVE_TOTAL_LIMIT;
}

/** 启动时读一次；坏数据回默认。 */
export async function loadArchiveTotalLimit(hostKey?: string): Promise<number> {
  const scope = sanitizeHostScope(hostKey ?? getActiveHostKey());
  const cached = caches.get(scope);
  if (cached !== undefined) return cached;
  try {
    let raw = await AsyncStorage.getItem(keyOf(scope));
    if (raw === null) {
      // 旧版只存了一个全局值：第一次读时归给这台电脑，然后删掉旧 key。
      const legacy = await AsyncStorage.getItem(LEGACY_KEY);
      if (legacy !== null) {
        const value = normalizeArchiveLimit(Number(legacy));
        caches.set(scope, value);
        await AsyncStorage.setItem(keyOf(scope), String(value));
        await AsyncStorage.removeItem(LEGACY_KEY);
        return value;
      }
    }
    const value = raw === null ? ARCHIVE_TOTAL_LIMIT : normalizeArchiveLimit(Number(raw));
    caches.set(scope, value);
    return value;
  } catch {
    caches.set(scope, ARCHIVE_TOTAL_LIMIT);
    return ARCHIVE_TOTAL_LIMIT;
  }
}

/** 保存新的总量上限（字节）。写失败也保留这一次的内存值。 */
export async function saveArchiveTotalLimit(bytes: number, hostKey?: string): Promise<number> {
  const scope = sanitizeHostScope(hostKey ?? getActiveHostKey());
  const value = normalizeArchiveLimit(bytes);
  caches.set(scope, value);
  try {
    await AsyncStorage.setItem(keyOf(scope), String(value));
  } catch {
    // 写不进去就只在这次运行里生效。
  }
  return value;
}

/** 旧的全局上限搬给指定电脑（一次性），避免升级后回到默认 200 MB。 */
export async function migrateLegacyArchiveLimit(legacyHostKey: string): Promise<void> {
  const scope = sanitizeHostScope(legacyHostKey);
  try {
    const legacy = await AsyncStorage.getItem(LEGACY_KEY);
    if (legacy === null) return;
    if ((await AsyncStorage.getItem(keyOf(scope))) === null) {
      const value = normalizeArchiveLimit(Number(legacy));
      caches.set(scope, value);
      await AsyncStorage.setItem(keyOf(scope), String(value));
    }
    await AsyncStorage.removeItem(LEGACY_KEY);
  } catch {
    // 下次启动再试。
  }
}

/** 电脑 id 从 url 哈希升级成 hostId 时，把上限设置一起搬过去。 */
export async function migrateArchiveLimitHostScope(fromKey: string, toKey: string): Promise<void> {
  const from = sanitizeHostScope(fromKey);
  const to = sanitizeHostScope(toKey);
  if (from === to) return;
  try {
    const raw = await AsyncStorage.getItem(keyOf(from));
    if (raw === null) return;
    const value = normalizeArchiveLimit(Number(raw));
    if ((await AsyncStorage.getItem(keyOf(to))) === null) {
      caches.set(to, value);
      await AsyncStorage.setItem(keyOf(to), String(value));
    }
    caches.delete(from);
    await AsyncStorage.removeItem(keyOf(from));
  } catch {
    // 下次再搬。
  }
}

/** 「200 MB」 / 「1 GB」 / 「512 MB」 / 「无上限」 */
export function formatArchiveLimit(bytes: number): string {
  if (bytes === ARCHIVE_LIMIT_UNLIMITED) return '无上限';
  const value = normalizeArchiveLimit(bytes);
  if (value >= 1024 * MB) {
    const gb = value / (1024 * MB);
    return (Number.isInteger(gb) ? String(gb) : gb.toFixed(1)) + ' GB';
  }
  return Math.round(value / MB) + ' MB';
}
