/**
 * archive-follow.ts - 「持续下载全部对话」这个总开关。
 *
 * 为什么需要单独存：它不只是"把现在的对话都转成持续"，还意味着**以后新建的对话
 * 也自动开始存**（用户 2026-12-07：应该自动对新的对话也生效）。所以要跨重启记住，
 * 否则重启后新对话就不再自动下载了。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { getActiveHostKey, hostScopedKey, sanitizeHostScope } from './host-scope';

/** 旧版所有电脑共用的三个 key：只用于一次性迁移。 */
const LEGACY_KEY = 'dshremote_archive_follow_all_v1';
const LEGACY_PROJECTS_KEY = 'dshremote_archive_follow_projects_v1';
const LEGACY_AUTO_ORPHANS_KEY = 'dshremote_archive_auto_orphans_v1';

/** 按电脑分开（用户 2026-12-22：一台设了持续下载，另一台不能跟着变）。 */
const KEY_PREFIX = 'dshremote_archive_follow_all_v2';
const PROJECTS_PREFIX = 'dshremote_archive_follow_projects_v2';
/** 自动删除「电脑上已经没有了」的离线档案（默认关）。 */
const AUTO_ORPHANS_PREFIX = 'dshremote_archive_auto_orphans_v2';

function scopeOf(hostKey?: string): string {
  return sanitizeHostScope(hostKey ?? getActiveHostKey());
}

function keyOf(prefix: string, hostKey?: string): string {
  return hostScopedKey(prefix, hostKey ?? getActiveHostKey());
}

const followAllCache = new Map<string, boolean>();
/** 哪些项目开了「持续下载整个项目」（projectId -> true），按电脑分开。 */
const projectCaches = new Map<string, Set<string>>();
const autoOrphansCache = new Map<string, boolean>();

/** 当前是否开着（同步；还没读过时按关闭算）。 */
export function archiveFollowAll(hostKey?: string): boolean {
  return followAllCache.get(scopeOf(hostKey)) === true;
}

export async function loadArchiveFollowAll(hostKey?: string): Promise<boolean> {
  const scope = scopeOf(hostKey);
  if (followAllCache.has(scope)) return followAllCache.get(scope) === true;
  try {
    let raw = await AsyncStorage.getItem(keyOf(KEY_PREFIX, scope));
    if (raw === null) {
      // 旧版全局开关：第一次读时归给这台电脑。
      const legacy = await AsyncStorage.getItem(LEGACY_KEY);
      if (legacy !== null) {
        raw = legacy;
        if (legacy === '1') await AsyncStorage.setItem(keyOf(KEY_PREFIX, scope), '1');
        await AsyncStorage.removeItem(LEGACY_KEY);
      }
    }
    followAllCache.set(scope, raw === '1');
  } catch {
    followAllCache.set(scope, false);
  }
  return followAllCache.get(scope) === true;
}

export async function saveArchiveFollowAll(enabled: boolean, hostKey?: string): Promise<void> {
  const scope = scopeOf(hostKey);
  followAllCache.set(scope, enabled);
  try {
    if (enabled) await AsyncStorage.setItem(keyOf(KEY_PREFIX, scope), '1');
    else await AsyncStorage.removeItem(keyOf(KEY_PREFIX, scope));
  } catch {
    // 写不进去就只在这次运行里生效。
  }
}

/* ------------------------------------------- 自动删除「电脑上已经没有了」的档案 */

/** 同步读：现在是否开着自动清理（还没读过按关算）。 */
export function archiveAutoDeleteOrphans(hostKey?: string): boolean {
  return autoOrphansCache.get(scopeOf(hostKey)) === true;
}

export async function loadArchiveAutoDeleteOrphans(hostKey?: string): Promise<boolean> {
  const scope = scopeOf(hostKey);
  if (autoOrphansCache.has(scope)) return autoOrphansCache.get(scope) === true;
  try {
    let raw = await AsyncStorage.getItem(keyOf(AUTO_ORPHANS_PREFIX, scope));
    if (raw === null) {
      const legacy = await AsyncStorage.getItem(LEGACY_AUTO_ORPHANS_KEY);
      if (legacy !== null) {
        raw = legacy;
        if (legacy === '1') await AsyncStorage.setItem(keyOf(AUTO_ORPHANS_PREFIX, scope), '1');
        await AsyncStorage.removeItem(LEGACY_AUTO_ORPHANS_KEY);
      }
    }
    autoOrphansCache.set(scope, raw === '1');
  } catch {
    autoOrphansCache.set(scope, false);
  }
  return autoOrphansCache.get(scope) === true;
}

export async function saveArchiveAutoDeleteOrphans(enabled: boolean, hostKey?: string): Promise<void> {
  const scope = scopeOf(hostKey);
  autoOrphansCache.set(scope, enabled);
  try {
    if (enabled) await AsyncStorage.setItem(keyOf(AUTO_ORPHANS_PREFIX, scope), '1');
    else await AsyncStorage.removeItem(keyOf(AUTO_ORPHANS_PREFIX, scope));
  } catch {
    // 同上：写失败只在这次运行里生效。
  }
}

/* --------------------------------------------------- 项目级：持续下载整个项目 */
/** 每个项目的开关（projectId -> true）。同步读。 */
export function followedProjectIds(hostKey?: string): Record<string, true> {
  const out: Record<string, true> = {};
  for (const id of projectCaches.get(scopeOf(hostKey)) ?? []) out[id] = true;
  return out;
}

export function isProjectFollowed(projectId: string, hostKey?: string): boolean {
  return projectCaches.get(scopeOf(hostKey))?.has(projectId) === true;
}

export async function loadFollowedProjects(hostKey?: string): Promise<Record<string, true>> {
  const scope = scopeOf(hostKey);
  if (!projectCaches.has(scope)) {
    try {
      let raw = await AsyncStorage.getItem(keyOf(PROJECTS_PREFIX, scope));
      if (raw === null) {
        const legacy = await AsyncStorage.getItem(LEGACY_PROJECTS_KEY);
        if (legacy !== null) {
          raw = legacy;
          await AsyncStorage.setItem(keyOf(PROJECTS_PREFIX, scope), legacy);
          await AsyncStorage.removeItem(LEGACY_PROJECTS_KEY);
        }
      }
      const list = raw === null ? [] : (JSON.parse(raw) as unknown);
      projectCaches.set(scope, new Set(
        Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string' && id.length > 0) : [],
      ));
    } catch {
      projectCaches.set(scope, new Set());
    }
  }
  return followedProjectIds(scope);
}

/** 打开/关闭某个项目的持续下载（跨重启记住；关掉时把 id 从表里删掉）。 */
export async function saveFollowedProject(projectId: string, enabled: boolean, hostKey?: string): Promise<Record<string, true>> {
  const scope = scopeOf(hostKey);
  if (typeof projectId !== 'string' || projectId.length === 0) return followedProjectIds(scope);
  const next = new Set(projectCaches.get(scope) ?? []);
  if (enabled) next.add(projectId);
  else next.delete(projectId);
  projectCaches.set(scope, next);
  try {
    if (next.size === 0) await AsyncStorage.removeItem(keyOf(PROJECTS_PREFIX, scope));
    else await AsyncStorage.setItem(keyOf(PROJECTS_PREFIX, scope), JSON.stringify([...next]));
  } catch {
    // 同上：写不进去就只在这次运行里生效。
  }
  return followedProjectIds(scope);
}

/* ----------------------------------------------- 一条档案「该不该持续」的判断 */

/**
 * 一条档案现在应不应该是「持续下载」（0.4.83 修的 bug）。
 *
 * 出事的样子（用户 2026-12-11）：那条对话本来是持续下载，用户「清空全部 →
 * 下载全部」之后，档案被删掉、重建成**快照**，总开关却还亮着 —— 开关说持续，
 * 实际一条都不持续，所以他继续聊、手机上只显示「有新内容」不更新。
 *
 * 根子是「持续」以前只记在档案的 `mode` 上：档案一删就丢，而重新下载走的是
 * 快照。现在的规则改成**看开关**：全局或项目持续开着，就算持续；只有用户
 * 单独把这条停掉（`followStopped`）才不跟。用户手动点「持续下载」时传 force，
 * 连「停过」也会盖掉。
 */
export interface FollowArchiveInput {
  /** 「持续下载全部」开着吗。 */
  followAll: boolean;
  /** 这条会话所在项目的「持续下载整个项目」开着吗。 */
  projectFollowed: boolean;
  /** 用户单独停过这一条吗（entry.followStopped）。 */
  stopped?: boolean;
  /** 这次是用户明确要求持续（点「持续下载」/「持续下载整个项目」）。 */
  force?: boolean;
}

export function shouldFollowArchive(input: FollowArchiveInput): boolean {
  if (input.force === true) return true;
  if (input.stopped === true) return false;
  return input.followAll || input.projectFollowed;
}

/* ------------------------------------------------------------ 按电脑迁移 */

/** 把一个旧版全局开关搬给指定电脑（目标已有值时以目标为准）。 */
async function moveLegacyFlag(legacyKey: string, prefix: string, scope: string): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(legacyKey);
    if (raw === null) return;
    const target = keyOf(prefix, scope);
    if ((await AsyncStorage.getItem(target)) === null) await AsyncStorage.setItem(target, raw);
    await AsyncStorage.removeItem(legacyKey);
  } catch {
    // 下次启动再试。
  }
}

/** 旧版全局设置（持续下载全部 / 项目持续 / 自动删无效会话）搬给指定电脑。 */
export async function migrateLegacyArchiveSettings(legacyHostKey: string): Promise<void> {
  const scope = sanitizeHostScope(legacyHostKey);
  await moveLegacyFlag(LEGACY_KEY, KEY_PREFIX, scope);
  await moveLegacyFlag(LEGACY_AUTO_ORPHANS_KEY, AUTO_ORPHANS_PREFIX, scope);
  try {
    const raw = await AsyncStorage.getItem(LEGACY_PROJECTS_KEY);
    if (raw !== null) {
      const target = keyOf(PROJECTS_PREFIX, scope);
      const existing = await AsyncStorage.getItem(target);
      if (existing === null) await AsyncStorage.setItem(target, raw);
      else {
        try {
          const left = JSON.parse(existing) as unknown;
          const right = JSON.parse(raw) as unknown;
          const merged = [...new Set([
            ...(Array.isArray(left) ? left.filter((id): id is string => typeof id === 'string') : []),
            ...(Array.isArray(right) ? right.filter((id): id is string => typeof id === 'string') : []),
          ])];
          await AsyncStorage.setItem(target, JSON.stringify(merged));
        } catch {
          // 坏数据不合并：保留目标已有值。
        }
      }
      await AsyncStorage.removeItem(LEGACY_PROJECTS_KEY);
    }
  } catch {
    // 下次启动再试。
  }
  followAllCache.delete(scope);
  autoOrphansCache.delete(scope);
  projectCaches.delete(scope);
}

/** 电脑 id 从 url 哈希升级成 hostId 时，把三个开关一起搬过去。 */
export async function migrateArchiveSettingsHostScope(fromKey: string, toKey: string): Promise<void> {
  const from = sanitizeHostScope(fromKey);
  const to = sanitizeHostScope(toKey);
  if (from === to) return;
  for (const prefix of [KEY_PREFIX, AUTO_ORPHANS_PREFIX, PROJECTS_PREFIX]) {
    try {
      const raw = await AsyncStorage.getItem(keyOf(prefix, from));
      if (raw === null) continue;
      const target = keyOf(prefix, to);
      if ((await AsyncStorage.getItem(target)) === null) await AsyncStorage.setItem(target, raw);
      await AsyncStorage.removeItem(keyOf(prefix, from));
    } catch {
      // 下次再搬。
    }
  }
  followAllCache.delete(from);
  autoOrphansCache.delete(from);
  projectCaches.delete(from);
}
