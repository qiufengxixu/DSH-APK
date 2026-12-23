/**
 * hosts.ts - 多个电脑端 DSH 的本地注册表。
 *
 * 一个手机可以配对多台电脑：每台电脑一条记录（hostId / 名字 / 地址 / 本机
 * 给它的别名），令牌按 hostId 存在 SecureStore（见 config.ts）。
 *
 * 别名（alias）只是手机本地的显示名，不会发给电脑；电脑那边给手机改的名字
 * 也只存在电脑上（插件 devices.json），两边互不影响。
 *
 * 存储：AsyncStorage 键 `dshremote_hosts_v1`（JSON 数组）、`dshremote_default_host_v1`。
 * 另外记一份「上次选中的电脑」`dshremote_active_host_v1`：手动切过、或者自动选中过
 * 哪一台，下次恢复就固定连那一台，不再被默认电脑抢走（2026-12-23 用户要求）。
 * 读回来的东西一律当不可信数据：坏记录丢掉，不影响其它电脑。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { uniqueOrigins } from './origin-race';
import type { StoredConnectionMeta } from './types';

export interface HostRecord {
  /** 稳定键：有 hostId 用 hostId，没有就由 baseUrl 生成。 */
  id: string;
  hostId?: string;
  /** 电脑上报的名字（会随 /v1/host 刷新）。 */
  name: string;
  /** 本机给这台电脑起的别名（本地显示，不发给电脑）。 */
  alias?: string;
  baseUrl: string;
  altBaseUrl?: string;
  origins: string[];
  deviceId: string;
  deviceName: string;
  lastConnectedAt?: number;
}

/** 设置页 / 选择器显示的一行。 */
export interface HostSummary {
  id: string;
  hostId?: string;
  name: string;
  alias?: string;
  baseUrl: string;
  online: boolean;
  isDefault: boolean;
  isActive: boolean;
}

const HOSTS_KEY = 'dshremote_hosts_v1';
const DEFAULT_KEY = 'dshremote_default_host_v1';
const ACTIVE_KEY = 'dshremote_active_host_v1';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** 地址比较用的规范形式：忽略大小写和结尾斜杠。 */
function originKey(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

/** SecureStore 的 key 只允许字母数字和 . - _ */
export function sanitizeHostKey(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** 没有 hostId 时由 baseUrl 生成一个稳定 id（FNV-1a）。 */
export function hostRecordId(hostId: string | undefined, baseUrl: string): string {
  const known = text(hostId);
  if (known !== undefined) return known;
  let hash = 0x811c9dc5;
  for (let index = 0; index < baseUrl.length; index += 1) {
    hash ^= baseUrl.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 'url-' + hash.toString(16).padStart(8, '0');
}

/** 本机显示名：别名优先，其次电脑名字，最后地址。 */
export function hostDisplayName(record: Pick<HostRecord, 'alias' | 'name' | 'baseUrl'>): string {
  const alias = text(record.alias);
  if (alias !== undefined) return alias;
  const name = text(record.name);
  return name ?? record.baseUrl;
}

/** 把旧的单电脑元数据变成一条主机记录。 */
export function hostRecordFromMeta(meta: StoredConnectionMeta): HostRecord {
  const id = hostRecordId(meta.hostId, meta.baseUrl);
  return {
    id,
    ...(meta.hostId ? { hostId: meta.hostId } : {}),
    name: meta.hostName ?? '',
    baseUrl: meta.baseUrl,
    ...(meta.altBaseUrl ? { altBaseUrl: meta.altBaseUrl } : {}),
    origins: uniqueOrigins([meta.baseUrl, meta.altBaseUrl, ...(meta.origins ?? [])]),
    deviceId: meta.deviceId,
    deviceName: meta.deviceName,
  };
}

function parseRecord(value: unknown): HostRecord | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  const baseUrl = text(value.baseUrl);
  if (id === undefined || baseUrl === undefined) return undefined;
  const hostId = text(value.hostId);
  const alias = text(value.alias);
  const alt = text(value.altBaseUrl);
  const origins = Array.isArray(value.origins)
    ? value.origins.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    id,
    ...(hostId === undefined ? {} : { hostId }),
    name: typeof value.name === 'string' ? value.name : '',
    ...(alias === undefined ? {} : { alias }),
    baseUrl,
    ...(alt !== undefined && alt !== baseUrl ? { altBaseUrl: alt } : {}),
    origins: uniqueOrigins([baseUrl, alt, ...origins]),
    deviceId: typeof value.deviceId === 'string' ? value.deviceId : '',
    deviceName: typeof value.deviceName === 'string' ? value.deviceName : '',
    ...(typeof value.lastConnectedAt === 'number' && Number.isFinite(value.lastConnectedAt)
      ? { lastConnectedAt: value.lastConnectedAt }
      : {}),
  };
}

export async function loadHosts(): Promise<HostRecord[]> {
  try {
    const raw = await AsyncStorage.getItem(HOSTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parseRecord)
      .filter((record): record is HostRecord => record !== undefined);
  } catch {
    return [];
  }
}

export async function saveHosts(hosts: HostRecord[]): Promise<void> {
  try {
    await AsyncStorage.setItem(HOSTS_KEY, JSON.stringify(hosts));
  } catch {
    // 非致命：这次运行仍可用。
  }
}

/**
 * 新增或合并一台电脑；保留本地别名，合并地址。返回合并后的列表。
 *
 * 旧版本只按地址记的电脑（没有 hostId）第一次连上后拿到 hostId 时，会认成
 * 同一条记录并把 id 升级成 hostId —— 否则同一台电脑会在列表里出现两次。
 */
export async function upsertHost(record: HostRecord): Promise<HostRecord[]> {
  const hosts = await loadHosts();
  let index = hosts.findIndex((item) =>
    item.id === record.id || (record.hostId !== undefined && item.hostId === record.hostId));
  if (index === -1 && record.hostId !== undefined) {
    index = hosts.findIndex(
      (item) => item.hostId === undefined && originKey(item.baseUrl) === originKey(record.baseUrl),
    );
  }
  if (index === -1) {
    hosts.push(record);
    index = hosts.length - 1;
  } else {
    const current = hosts[index]!;
    const alias = current.alias ?? record.alias;
    hosts[index] = {
      ...current,
      ...record,
      // 拿到 hostId 之后 id 换成 hostId（稳定键），别名继续沿用。
      id: record.id,
      ...(alias === undefined ? {} : { alias }),
      name: record.name || current.name,
      baseUrl: record.baseUrl || current.baseUrl,
      origins: uniqueOrigins([record.baseUrl, record.altBaseUrl, ...record.origins, ...current.origins])
    };
  }
  // 合并后不允许出现两条同 id 的记录（升级 id 时旧记录已经被覆盖，这里兜底）。
  const next = hosts.filter((item, position) => position === index || item.id !== record.id);
  await saveHosts(next);
  return next;
}

export async function removeHostRecord(id: string): Promise<HostRecord[]> {
  const hosts = await loadHosts();
  const next = hosts.filter((item) => item.id !== id);
  await saveHosts(next);
  return next;
}

export async function loadDefaultHostId(): Promise<string | null> {
  try {
    const value = await AsyncStorage.getItem(DEFAULT_KEY);
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export async function saveDefaultHostId(id: string | null): Promise<void> {
  try {
    if (id === null || id.length === 0) await AsyncStorage.removeItem(DEFAULT_KEY);
    else await AsyncStorage.setItem(DEFAULT_KEY, id);
  } catch {
    // 非致命。
  }
}

/** 上次选中的电脑 id（手动切换、自动选中、配对成功都会写）。 */
export async function loadActiveHostId(): Promise<string | null> {
  try {
    const value = await AsyncStorage.getItem(ACTIVE_KEY);
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** 固定下次要打开的电脑；传 null 清除（移除最后一台时）。 */
export async function saveActiveHostId(id: string | null): Promise<void> {
  try {
    if (id === null || id.length === 0) await AsyncStorage.removeItem(ACTIVE_KEY);
    else await AsyncStorage.setItem(ACTIVE_KEY, id);
  } catch {
    // 非致命：这次运行仍按内存里的 activeHostId 走。
  }
}

/** 给设置页 / 选择器用的列表（在线状态、默认、当前）。 */
export function summarizeHosts(
  records: HostRecord[],
  options: { online: Record<string, boolean>; defaultHostId: string | null; activeHostId?: string },
): HostSummary[] {
  return records.map((record) => ({
    id: record.id,
    ...(record.hostId === undefined ? {} : { hostId: record.hostId }),
    name: record.name,
    ...(record.alias === undefined ? {} : { alias: record.alias }),
    baseUrl: record.baseUrl,
    online: options.online[record.id] === true,
    isDefault: options.defaultHostId === record.id,
    isActive: options.activeHostId === record.id,
  }));
}
