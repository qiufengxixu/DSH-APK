/**
 * archive-follow.ts - 「持续下载全部对话」这个总开关。
 *
 * 为什么需要单独存：它不只是"把现在的对话都转成持续"，还意味着**以后新建的对话
 * 也自动开始存**（用户 2026-12-07：应该自动对新的对话也生效）。所以要跨重启记住，
 * 否则重启后新对话就不再自动下载了。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'dshremote_archive_follow_all_v1';
const PROJECTS_KEY = 'dshremote_archive_follow_projects_v1';
/** 自动删除「电脑上已经没有了」的离线档案（默认关）。 */
const AUTO_ORPHANS_KEY = 'dshremote_archive_auto_orphans_v1';


let cached: boolean | undefined;
/** 哪些项目开了「持续下载整个项目」（projectId -> true）。 */
let projectCache: Set<string> | undefined;

/** 当前是否开着（同步；还没读过时按关闭算）。 */
export function archiveFollowAll(): boolean {
  return cached === true;
}

export async function loadArchiveFollowAll(): Promise<boolean> {
  try {
    cached = (await AsyncStorage.getItem(KEY)) === '1';
  } catch {
    cached = false;
  }
  return cached === true;
}

export async function saveArchiveFollowAll(enabled: boolean): Promise<void> {
  cached = enabled;
  try {
    if (enabled) await AsyncStorage.setItem(KEY, '1');
    else await AsyncStorage.removeItem(KEY);
  } catch {
    // 写不进去就只在这次运行里生效。
  }
}

/* ------------------------------------------- 自动删除「电脑上已经没有了」的档案 */

let autoOrphans: boolean | undefined;

/** 同步读：现在是否开着自动清理（还没读过按关算）。 */
export function archiveAutoDeleteOrphans(): boolean {
  return autoOrphans === true;
}

export async function loadArchiveAutoDeleteOrphans(): Promise<boolean> {
  try {
    autoOrphans = (await AsyncStorage.getItem(AUTO_ORPHANS_KEY)) === '1';
  } catch {
    autoOrphans = false;
  }
  return autoOrphans === true;
}

export async function saveArchiveAutoDeleteOrphans(enabled: boolean): Promise<void> {
  autoOrphans = enabled;
  try {
    if (enabled) await AsyncStorage.setItem(AUTO_ORPHANS_KEY, '1');
    else await AsyncStorage.removeItem(AUTO_ORPHANS_KEY);
  } catch {
    // 同上：写失败只在这次运行里生效。
  }
}

/* --------------------------------------------------- 项目级：持续下载整个项目 */
/** 每个项目的开关（projectId -> true）。同步读。 */
export function followedProjectIds(): Record<string, true> {
  const out: Record<string, true> = {};
  for (const id of projectCache ?? []) out[id] = true;
  return out;
}

export function isProjectFollowed(projectId: string): boolean {
  return projectCache?.has(projectId) === true;
}

export async function loadFollowedProjects(): Promise<Record<string, true>> {
  try {
    const raw = await AsyncStorage.getItem(PROJECTS_KEY);
    const list = raw === null ? [] : (JSON.parse(raw) as unknown);
    projectCache = new Set(
      Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string' && id.length > 0) : [],
    );
  } catch {
    projectCache = new Set();
  }
  return followedProjectIds();
}

/** 打开/关闭某个项目的持续下载（跨重启记住；关掉时把 id 从表里删掉）。 */
export async function saveFollowedProject(projectId: string, enabled: boolean): Promise<Record<string, true>> {
  if (typeof projectId !== 'string' || projectId.length === 0) return followedProjectIds();
  const next = new Set(projectCache ?? []);
  if (enabled) next.add(projectId);
  else next.delete(projectId);
  projectCache = next;
  try {
    if (next.size === 0) await AsyncStorage.removeItem(PROJECTS_KEY);
    else await AsyncStorage.setItem(PROJECTS_KEY, JSON.stringify([...next]));
  } catch {
    // 同上：写不进去就只在这次运行里生效。
  }
  return followedProjectIds();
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
