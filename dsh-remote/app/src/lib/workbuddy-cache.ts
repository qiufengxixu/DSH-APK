/**
 * workbuddy-cache.ts - 最后一次网关检测的结果。
 *
 * 用户 2026-12-07：退出网关检测页后结果就没了，每次都要重新输入面板密码。
 * 这里只存**结果**（`WorkBuddyCheck`，本身不含密码、不含 token），不存密码。
 *
 * 读回来的东西一律当不可信数据处理：字段缺失、类型不对、被手改过，都当成
 * 「没有缓存」，绝不因为一次坏的读取让页面崩掉。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import type {
  WorkBuddyAccountDetail,
  WorkBuddyCheck,
  WorkBuddyCheckItem,
  WorkBuddyCreditDetail,
  WorkBuddyCreditPackage,
  WorkBuddyModelDetail,
} from './types';

const KEY = 'dshremote_workbuddy_check_v1';

let cached: WorkBuddyCheck | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseItem(value: unknown): WorkBuddyCheckItem | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  if (id === undefined) return undefined;
  const ok = typeof value.ok === 'boolean' ? value.ok : value.ok === null ? null : undefined;
  if (ok === undefined) return undefined;
  return {
    id,
    name: text(value.name) ?? id,
    ok,
    ms: num(value.ms) ?? 0,
    detail: typeof value.detail === 'string' ? value.detail : '',
  };
}

function parseAccountRow(value: unknown): WorkBuddyAccountDetail | undefined {
  if (!isRecord(value)) return undefined;
  const name = text(value.name);
  const status = text(value.status);
  if (name === undefined || status === undefined) return undefined;
  return {
    name,
    status,
    until: num(value.until) ?? null,
    remaining: Math.max(0, num(value.remaining) ?? 0),
  };
}

function parseModelRow(value: unknown): WorkBuddyModelDetail | undefined {
  if (!isRecord(value)) return undefined;
  const model = text(value.model);
  if (model === undefined) return undefined;
  const realm = text(value.realm);
  const detail = Array.isArray(value.detail)
    ? value.detail.map(parseAccountRow).filter((row): row is WorkBuddyAccountDetail => row !== undefined)
    : [];
  return {
    model,
    ...(realm === undefined ? {} : { realm }),
    ready: value.ready === true,
    usable: Math.max(0, num(value.usable) ?? 0),
    total: Math.max(0, num(value.total) ?? 0),
    status: text(value.status) ?? '',
    until: num(value.until) ?? null,
    remaining: Math.max(0, num(value.remaining) ?? 0),
    detail,
  };
}

function parseCreditPackage(value: unknown): WorkBuddyCreditPackage | undefined {
  if (!isRecord(value)) return undefined;
  const remain = num(value.remain);
  if (remain === undefined) return undefined;
  const expiresAt = num(value.expiresAt);
  return {
    name: text(value.name) ?? '积分包',
    remain: Math.max(0, remain),
    expiresAt: expiresAt !== undefined && expiresAt > 0 ? expiresAt : null,
  };
}

function parseCreditRow(value: unknown): WorkBuddyCreditDetail | undefined {
  if (!isRecord(value)) return undefined;
  const name = text(value.name);
  if (name === undefined) return undefined;
  const realm = text(value.realm);
  const packages = Array.isArray(value.packages)
    ? value.packages
        .map(parseCreditPackage)
        .filter((item): item is WorkBuddyCreditPackage => item !== undefined)
    : [];
  const error = text(value.error);
  const updatedAt = num(value.updatedAt);
  return {
    name,
    ...(realm === undefined ? {} : { realm }),
    remain: Math.max(0, num(value.remain) ?? 0),
    size: Math.max(0, num(value.size) ?? 0),
    used: Math.max(0, num(value.used) ?? 0),
    updatedAt: updatedAt !== undefined && updatedAt > 0 ? updatedAt : null,
    packages,
    ...(error === undefined ? {} : { error }),
  };
}

/** 存进 storage 的 JSON 还原成可渲染的结果；不合法就是 `undefined`。 */
export function parseStoredWorkBuddyCheck(raw: unknown): WorkBuddyCheck | undefined {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.trim().length === 0) return undefined;
    try {
      value = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (!isRecord(value)) return undefined;
  const checkedAt = num(value.checkedAt);
  if (checkedAt === undefined || checkedAt <= 0) return undefined;
  const items = Array.isArray(value.items)
    ? value.items.map(parseItem).filter((item): item is WorkBuddyCheckItem => item !== undefined)
    : [];
  if (items.length === 0) return undefined;
  const models = Array.isArray(value.models)
    ? value.models.map(parseModelRow).filter((row): row is WorkBuddyModelDetail => row !== undefined)
    : undefined;
  const credits = Array.isArray(value.credits)
    ? value.credits.map(parseCreditRow).filter((row): row is WorkBuddyCreditDetail => row !== undefined)
    : undefined;
  return {
    ok: value.ok === true,
    checkedAt,
    mode: value.mode === 'panel' ? 'panel' : 'public',
    items,
    ...(models === undefined ? {} : { models }),
    ...(credits === undefined ? {} : { credits }),
    ...(isRecord(value.summary) ? { summary: value.summary } : {}),
  };
}

/** 同步读上次的结果（还没读过就是 undefined）。 */
export function lastWorkBuddyCheck(): WorkBuddyCheck | undefined {
  return cached;
}

export async function loadWorkBuddyCheck(): Promise<WorkBuddyCheck | undefined> {
  try {
    cached = parseStoredWorkBuddyCheck(await AsyncStorage.getItem(KEY));
  } catch {
    cached = undefined;
  }
  return cached;
}

export async function saveWorkBuddyCheck(check: WorkBuddyCheck): Promise<void> {
  cached = check;
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify(check));
  } catch {
    // 写不进去就只在这次运行里看得到，不打扰用户。
  }
}

export async function clearWorkBuddyCheck(): Promise<void> {
  cached = undefined;
  try {
    await AsyncStorage.removeItem(KEY);
  } catch {
    // 同上。
  }
}
