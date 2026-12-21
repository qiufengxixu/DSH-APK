/**
 * archive-cleanup.ts - 「清理离线档案」页要显示的分组（纯逻辑，可直接 node --test）。
 *
 * 用户 2026-12-10：「清理应该也要让用户自己选清理什么对话，而不是软件给用户决定，
 * 对话的分类就按文件夹来，就跟正常看文件夹对话是一样的，勾选的清除即可，也要有个
 * 自动计算，让用户能看见清除勾选了多少内存，清除这些内容剩下的总共有多少内存」。
 *
 * 所以这里只做三件事，都不碰文件系统：
 * 1. **按文件夹分组**：复用会话列表那一套 `groupSessionProjects`（同一个项目 id、
 *    同一个顺序、同一个名字），所以清理页里的文件夹和会话列表里看到的是同一批；
 * 2. 只留下**有离线档案**的对话（没下载过的没什么可删），每组按体积从大到小 ——
 *    想腾空间时大的先看见；
 * 3. 勾选后的合计：已选多少条 / 多少字节 / 删完还剩多少（页面底部那两行就念它）。
 *
 * 电脑上已经找不到的档案（对话被归档、项目被删）不混进正常文件夹，单独一组
 * 「电脑上已找不到」，免得用户以为那是现存的对话。
 */

import type { ArchiveIndex } from './archive-format.ts';
import { groupSessionProjects } from './projects.ts';
import type { SessionRow, WorkspaceRow } from './types.ts';

/** 「电脑上已找不到」那一组的 id（不会和 `workspace:` 撞）。 */
export const CLEANUP_MISSING_GROUP = 'missing';

export interface CleanupRow {
  sessionId: string;
  /** 对话标题；没有就用档案里记的，再没有就是「未命名对话」。 */
  title: string;
  bytes: number;
}

export interface CleanupGroup {
  id: string;
  name: string;
  rows: CleanupRow[];
  /** 这一组的合计字节。 */
  bytes: number;
}

export interface CleanupInput {
  archives: ArchiveIndex | null | undefined;
  sessions: readonly SessionRow[];
  workspaces?: readonly WorkspaceRow[];
}

export interface CleanupTotals {
  /** 勾了几条。 */
  count: number;
  /** 勾选的合计字节。 */
  bytes: number;
  /** 全部档案的合计字节。 */
  total: number;
  /** 删掉勾选的之后还剩多少。 */
  remaining: number;
}

function titleOf(rowTitle: string | null | undefined, entryTitle: string | null | undefined): string {
  const row = typeof rowTitle === 'string' ? rowTitle.trim() : '';
  if (row.length > 0) return row;
  const entry = typeof entryTitle === 'string' ? entryTitle.trim() : '';
  return entry.length > 0 ? entry : '未命名对话';
}

function bytesOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 组内排序：体积大的先看见（同体积按标题，稳定）。 */
function sortRows(rows: CleanupRow[]): CleanupRow[] {
  return rows.sort((left, right) => right.bytes - left.bytes || left.title.localeCompare(right.title));
}

function sumBytes(rows: readonly CleanupRow[]): number {
  let total = 0;
  for (const row of rows) total += row.bytes;
  return total;
}

/** 有档案的对话按文件夹分组（顺序与会话列表一致，失效档案单独一组放最后）。 */
export function archiveCleanupGroups(input: CleanupInput): CleanupGroup[] {
  const index = input.archives ?? {};
  const archived = new Map<string, { title: string; bytes: number }>();
  for (const [sessionId, entry] of Object.entries(index)) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) continue;
    if (entry === undefined || entry === null) continue;
    archived.set(sessionId, { title: typeof entry.title === 'string' ? entry.title : '', bytes: bytesOf(entry.bytes) });
  }
  if (archived.size === 0) return [];

  const groups: CleanupGroup[] = [];
  const used = new Set<string>();
  for (const project of groupSessionProjects(input.sessions ?? [], input.workspaces)) {
    const rows: CleanupRow[] = [];
    for (const session of project.sessions) {
      const entry = archived.get(session.sessionId);
      if (entry === undefined) continue;
      used.add(session.sessionId);
      rows.push({ sessionId: session.sessionId, title: titleOf(session.title, entry.title), bytes: entry.bytes });
    }
    if (rows.length === 0) continue;
    const sorted = sortRows(rows);
    groups.push({ id: project.id, name: project.name, rows: sorted, bytes: sumBytes(sorted) });
  }

  const missing: CleanupRow[] = [];
  for (const [sessionId, entry] of archived) {
    if (used.has(sessionId)) continue;
    missing.push({ sessionId, title: titleOf(undefined, entry.title), bytes: entry.bytes });
  }
  if (missing.length > 0) {
    const sorted = sortRows(missing);
    groups.push({ id: CLEANUP_MISSING_GROUP, name: '电脑上已找不到', rows: sorted, bytes: sumBytes(sorted) });
  }
  return groups;
}

/** 勾选的合计：已选几条、多少字节、删完还剩多少。 */
export function cleanupTotals(
  groups: readonly CleanupGroup[],
  selected: ReadonlySet<string>,
): CleanupTotals {
  let total = 0;
  let bytes = 0;
  let count = 0;
  for (const group of groups) {
    for (const row of group.rows) {
      total += row.bytes;
      if (!selected.has(row.sessionId)) continue;
      bytes += row.bytes;
      count += 1;
    }
  }
  return { count, bytes, total, remaining: total - bytes };
}

/** 一组里全部勾上了吗（用来画文件夹那一行的勾选状态）。 */
export function groupFullySelected(group: CleanupGroup, selected: ReadonlySet<string>): boolean {
  return group.rows.length > 0 && group.rows.every((row) => selected.has(row.sessionId));
}

/** 勾了这一组里的任意一条吗（文件夹那一行显示「半选」）。 */
export function groupPartiallySelected(group: CleanupGroup, selected: ReadonlySet<string>): boolean {
  return group.rows.some((row) => selected.has(row.sessionId)) && !groupFullySelected(group, selected);
}
