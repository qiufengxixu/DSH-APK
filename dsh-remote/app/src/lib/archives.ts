/**
 * archives.ts - 离线档案的落盘层：`Paths.document/archives/*.jsonl` + AsyncStorage 索引。
 *
 * 分工：纯逻辑（脱敏、去重、容量、索引形状）在 archive-format.ts；拉数据在
 * archive-sync.ts；这里只负责「真的写进去、真的删掉、索引和文件永远说得一样」。
 *
 * 三条不变量：
 * 1. **串行**：所有写操作进一条 Promise 队列。持续模式会在多个时机追加（SSE
 *    事件、状态帧、回前台补齐、兜底扫描），并发写同一文件会写出交错的行。
 * 2. **不留半截**：追加永远是一整批完整行一次 `write(..., { append: true })`；
 *    快照先写 `.part` 再 move 覆盖，取消只删 `.part`。
 * 3. **索引最后写**：文件成功落盘后才更新索引，所以索引不会指向一个没写完的文件。
 *
 * 容错风格参照 offline-cache.ts：读失败 / JSON 坏 / 文件没了 都退回「没有这份档案」，
 * 但写失败会抛错（下载任务要能告诉用户「没存上」）。
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, EncodingType, File, Paths } from 'expo-file-system';

import {
  ARCHIVE_DIR,
  ARCHIVE_INDEX_KEY,
  archiveFileName,
  latestEventTime,
  newArchiveEvents,
  parseArchiveIndex,
  parseArchiveText,
  planAppend,
  totalArchiveBytes,
  type AppendPlan,
  type ArchiveEntry,
  type ArchiveIndex,
  type ArchiveLine,
} from './archive-format';
import {
  archiveLiveEvent,
  liveArchiveIsStale,
  parseArchiveLive,
  toArchiveLiveFile,
  type ArchiveLiveFile,
  type ArchiveLiveState,
} from './archive-live';
import { archiveTotalLimit } from './archive-limit';
import type { SessionEvent } from './types';

/** 设置页里显示的保存位置（App 私有目录，卸载即删）。 */
export const ARCHIVE_LOCATION_LABEL = 'App 私有目录（archives/，卸载 App 会删除）';

/* --------------------------------------------------------------- 串行队列 */

let queue: Promise<unknown> = Promise.resolve();

/** 所有写操作排队执行；一次失败不会卡住后面的任务。 */
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/* ------------------------------------------------------------------ 索引 */

let indexCache: ArchiveIndex | null = null;

/** 当前索引（首次读 AsyncStorage，之后走内存）。返回值当作只读。 */
export async function loadArchives(): Promise<ArchiveIndex> {
  if (indexCache !== null) return indexCache;
  let raw: string | null = null;
  try {
    raw = await AsyncStorage.getItem(ARCHIVE_INDEX_KEY);
  } catch {
    raw = null;
  }
  indexCache = parseArchiveIndex(raw);
  return indexCache;
}

/** 写索引：先换内存，再落盘。落盘失败会抛错，让下载任务显式失败。 */
async function persist(next: ArchiveIndex): Promise<ArchiveIndex> {
  indexCache = next;
  await AsyncStorage.setItem(ARCHIVE_INDEX_KEY, JSON.stringify(next));
  return next;
}

/** 测试与「断开配对」用：忘掉内存里的索引。 */
export function resetArchiveCache(): void {
  indexCache = null;
}

/* ------------------------------------------------------------- 目录与文件 */

function archiveDirectory(): Directory {
  const directory = new Directory(Paths.document, ARCHIVE_DIR);
  try {
    // 已存在时 idempotent 不抛错；真正无法创建时留给后面的写操作报错。
    directory.create({ idempotent: true, intermediates: true });
  } catch {
    // 忽略：目录通常已经存在。
  }
  return directory;
}

function fileNameOf(entry: ArchiveEntry | undefined, sessionId: string): string {
  const recorded = entry?.file;
  if (typeof recorded === 'string' && recorded.startsWith(ARCHIVE_DIR + '/')) {
    const name = recorded.slice(ARCHIVE_DIR.length + 1);
    if (name.length > 0 && !name.includes('/')) return name;
  }
  return archiveFileName(sessionId);
}

/** 正在输出的助手文字属于哪个侧车文件（和 `.jsonl` 放在同一目录）。 */
function liveFileNameOf(entry: ArchiveEntry | undefined, sessionId: string): string {
  return fileNameOf(entry, sessionId) + '.live.json';
}

function fileSize(file: File): number | undefined {
  try {
    const size = file.size;
    return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : undefined;
  } catch {
    return undefined;
  }
}

function deleteQuietly(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // 删不掉就算了：下一次快照会覆盖它。
  }
}

function maxOf(values: readonly (number | undefined)[]): number {
  let value = 0;
  for (const item of values) {
    if (typeof item === 'number' && Number.isFinite(item) && item > value) value = item;
  }
  return value;
}

function minOf(values: readonly (number | undefined)[]): number {
  let value = 0;
  for (const item of values) {
    if (typeof item !== 'number' || !Number.isFinite(item)) continue;
    if (value === 0 || item < value) value = item;
  }
  return value;
}

/* ------------------------------------------------------------------ 读取 */

export interface LoadedArchive {
  entry: ArchiveEntry;
  events: SessionEvent[];
  badLines: number;
}

/**
 * 读一份档案（事件已按 seq 升序、已去重）。
 *
 * 索引里有、文件却没了（用户清了 App 数据、换机恢复）→ 顺手把这条索引剪掉，
 * 不让界面显示一个点不开的「已下载」。
 */
export async function readArchive(
  sessionId: string,
  options: { includeLive?: boolean } = {},
): Promise<LoadedArchive | null> {
  if (!sessionId) return null;
  const index = await loadArchives();
  const entry = index[sessionId];
  if (entry === undefined) return null;
  const directory = archiveDirectory();
  const file = new File(directory, fileNameOf(entry, sessionId));
  let text: string;
  try {
    if (!file.exists) {
      void serialize(async () => {
        const current = await loadArchives();
        if (current[sessionId] === undefined) return;
        const next = { ...current };
        delete next[sessionId];
        await persist(next);
      });
      return null;
    }
    text = await file.text();
  } catch {
    return null;
  }
  const parsed = parseArchiveText(text);
  let events = parsed.events;
  // 回合还在跑时，旁路文件里是已经显示出来、但 DSH 还没写进日志的助手文字。
  // 在线快路径（seedArchiveEvents）不该把这段合成的文字铺进去，否则会和
  // 实时流重复；离线回放则要能读到它。
  if (options.includeLive !== false && entry.mode === 'follow') {
    const live = await readArchiveLive(sessionId);
    if (live !== null && !liveArchiveIsStale(live, events)) {
      const lastSeq = events.reduce((max, event) => (
        typeof event.seq === 'number' && Number.isFinite(event.seq) && event.seq > max ? event.seq : max
      ), entry.lastSeq);
      const liveEvent = archiveLiveEvent(live, lastSeq);
      if (liveEvent !== null) events = [...events, liveEvent];
    }
  }
  return { entry, events, badLines: parsed.badLines };
}

/* ------------------------------------------------------------ 正在输出旁路 */

/**
 * 读 `.live.json`。文件不存在 / 坏 JSON / 字段不全都当没有，不能拖垮离线回放。
 */
export async function readArchiveLive(sessionId: string): Promise<ArchiveLiveFile | null> {
  if (!sessionId) return null;
  const index = await loadArchives();
  const entry = index[sessionId];
  try {
    const directory = archiveDirectory();
    const file = new File(directory, liveFileNameOf(entry, sessionId));
    if (!file.exists) return null;
    return parseArchiveLive(await file.text());
  } catch {
    return null;
  }
}

/**
 * 把「正在输出的助手文字」写进旁路文件。
 *
 * 只有持续档案会写；正文为空就删掉旁路。整份重写（不追加）——它始终只有
 * 当前这一份快照，覆盖写才不会像追加合成事件那样越积越多。
 */
export async function writeArchiveLive(sessionId: string, state: ArchiveLiveState): Promise<void> {
  if (!sessionId) return;
  await serialize(async () => {
    const index = await loadArchives();
    const entry = index[sessionId];
    if (entry === undefined || entry.mode !== 'follow' || entry.truncated) return;
    const directory = archiveDirectory();
    const file = new File(directory, liveFileNameOf(entry, sessionId));
    const payload = toArchiveLiveFile(state, Date.now());
    if (payload === null) {
      deleteQuietly(file);
      return;
    }
    if (!file.exists) file.create({ intermediates: true });
    await file.write(JSON.stringify(payload), { encoding: EncodingType.UTF8 });
  });
}

/** 最终事件落盘 / 用户停止持续下载后，删掉正在输出的旁路。 */
export async function clearArchiveLive(sessionId: string): Promise<void> {
  if (!sessionId) return;
  await serialize(async () => {
    const index = await loadArchives();
    const entry = index[sessionId];
    const directory = archiveDirectory();
    const names = new Set<string>([archiveFileName(sessionId) + '.live.json']);
    if (entry !== undefined) names.add(liveFileNameOf(entry, sessionId));
    for (const name of names) deleteQuietly(new File(directory, name));
  });
}

/* ---------------------------------------------------------------- 写快照 */

export interface SnapshotWriteInput {
  sessionId: string;
  title: string;
  projectId?: string | null;
  hostId?: string;
  /** 已按 seq 升序、已按容量裁好的行。 */
  items: readonly ArchiveLine[];
  truncated?: boolean;
}

/**
 * 用一份快照整体替换档案。
 *
 * 流程：写 `.part` → move 覆盖正式文件 → 写索引。中途抛错或用户取消时，
 * 正式文件和索引都还是原来那份（取消的删除由调用方负责，或者下次快照覆盖）。
 */
export async function writeArchiveSnapshot(input: SnapshotWriteInput): Promise<ArchiveEntry> {
  const { sessionId } = input;
  return serialize(async () => {
    const index = await loadArchives();
    const previous = index[sessionId];
    const directory = archiveDirectory();
    const name = fileNameOf(previous, sessionId);
    const target = new File(directory, name);
    const partial = new File(directory, '.' + name + '.part');
    const body = input.items.map((item) => item.line).join('\n');
    try {
      deleteQuietly(partial);
      partial.create({ intermediates: true });
      // 一次写完整个快照：不追加、不覆盖半截。
      await partial.write(body.length > 0 ? body + '\n' : '', { encoding: EncodingType.UTF8 });
      // 用 move(overwrite) 原子替换，而不是「先删旧文件再移动」：后者一旦移动失败，
      // 旧档案就白丢了（快照失败应该什么都没变）。
      try {
        await partial.move(target, { overwrite: true });
      } catch (error) {
        // 只有「目标已存在」（平台不支持覆盖）才退回删了再移；其它错误（磁盘满、
        // 权限、文件系统被回收）必须原样抛出，绝不能把旧档案删掉换一个半成品。
        const message = error instanceof Error ? error.message : String(error);
        if (!target.exists || !/exist|already\s+exists|已存在/i.test(message)) throw error;
        target.delete();
        await partial.move(target);
      }
    } catch (error) {
      deleteQuietly(partial);
      throw error;
    }
    const seqs = input.items.map((item) => item.seq);
    const savedAt = Date.now();
    const eventTime = latestEventTime(input.items);
    const entry: ArchiveEntry = {
      title: input.title.trim() || previous?.title || '',
      projectId: input.projectId === undefined ? previous?.projectId ?? null : input.projectId,
      // 「持续」由用户显式停止；重新快照不该悄悄把它降级。
      mode: previous?.mode === 'follow' ? 'follow' : 'snapshot',
      savedAt,
      lastSeq: maxOf(seqs),
      bytes: fileSize(target) ?? 0,
      events: input.items.length,
      firstSeq: minOf(seqs),
      updatedAt: savedAt,
      truncated: input.truncated === true,
      file: ARCHIVE_DIR + '/' + name,
      ...(eventTime > 0 ? { hostUpdatedAt: eventTime } : previous?.hostUpdatedAt ? { hostUpdatedAt: previous.hostUpdatedAt } : {}),
      ...(input.hostId !== undefined && input.hostId.length > 0
        ? { hostId: input.hostId }
        : previous?.hostId !== undefined
          ? { hostId: previous.hostId }
          : {}),
    };
    const next = { ...index, [sessionId]: entry };
    await persist(next);
    return entry;
  });
}

/* ---------------------------------------------------------------- 追加 */

export interface AppendInput {
  sessionId: string;
  items: readonly ArchiveLine[];
}

export interface AppendResult {
  entry?: ArchiveEntry;
  added: number;
  bytes: number;
  truncated: boolean;
  reason?: AppendPlan['reason'];
  /** 索引里没有这个会话，或者文件已经被删了。 */
  missing?: boolean;
}

/**
 * 往已有档案尾部追加。
 *
 * 去重在这里做第二遍：调用方（store）先按内存里的 lastSeq 过滤一次，但两条
 * 追加可能同时排队，队列内的这次检查才是权威。
 */
export async function appendArchiveEntries(input: AppendInput): Promise<AppendResult> {
  const { sessionId } = input;
  return serialize(async () => {
    const index = await loadArchives();
    const current = index[sessionId];
    if (current === undefined) return { added: 0, bytes: 0, truncated: false, missing: true };
    const fresh: ArchiveLine[] = [];
    for (const item of input.items) {
      if (typeof item.seq !== 'number' || !Number.isFinite(item.seq)) continue;
      if (item.seq <= current.lastSeq) continue;
      fresh.push(item);
    }
    if (fresh.length === 0) return { added: 0, bytes: 0, truncated: false, entry: current };

    const plan = planAppend({
      // 追加不替换任何东西：`currentBytes` 是 0，`totalBytes` 就是现在的总占用，
      // 于是余量 = 上限 − 总占用（0.4.74 起上限是总占用的硬上限；以前把本会话已有的
      // 字节扣掉了，总量能超出上限一整份档案）。
      currentBytes: 0,
      totalBytes: totalArchiveBytes(index),
      items: fresh,
      // 只有总量上限由用户设置；单条对话不再单独设限（2026-12-05 用户要求放开）。
      totalLimit: archiveTotalLimit(),
    });
    if (plan.items.length === 0) {
      // 一点也放不下了：记下「已截断」并停止持续（mode 保留，用户可删除或重新快照）。
      const entry: ArchiveEntry = { ...current, truncated: true, updatedAt: Date.now() };
      const next = { ...index, [sessionId]: entry };
      await persist(next);
      return { entry, added: 0, bytes: 0, truncated: true, ...(plan.reason === undefined ? {} : { reason: plan.reason }) };
    }

    const directory = archiveDirectory();
    const file = new File(directory, fileNameOf(current, sessionId));
    if (!file.exists) {
      // 文件被清掉了（用户清数据 / 备份恢复不完整）：索引跟着清，别留一个空壳。
      const next = { ...index };
      delete next[sessionId];
      await persist(next);
      return { added: 0, bytes: 0, truncated: false, missing: true };
    }

    const text = plan.items.map((item) => item.line).join('\n') + '\n';
    await file.write(text, { encoding: EncodingType.UTF8, append: true });

    const seqs = plan.items.map((item) => item.seq);
    const eventTime = latestEventTime(plan.items);
    const entry: ArchiveEntry = {
      ...current,
      bytes: fileSize(file) ?? current.bytes + plan.bytes,
      events: current.events + plan.items.length,
      lastSeq: Math.max(current.lastSeq, maxOf(seqs)),
      firstSeq: current.firstSeq > 0 ? Math.min(current.firstSeq, minOf(seqs) || current.firstSeq) : minOf(seqs),
      updatedAt: Date.now(),
      truncated: current.truncated || plan.truncated,
      ...(eventTime > (current.hostUpdatedAt ?? 0) ? { hostUpdatedAt: eventTime } : {}),
    };
    const next = { ...index, [sessionId]: entry };
    await persist(next);
    return {
      entry,
      added: plan.items.length,
      bytes: plan.bytes,
      truncated: plan.truncated,
      ...(plan.reason === undefined ? {} : { reason: plan.reason }),
    };
  });
}

/* ---------------------------------------------------------------- 删除 */

/** 删一份档案（文件 + 索引项 + 残留的 .part）。返回是否真的删到了索引项。 */
export async function deleteArchive(sessionId: string): Promise<boolean> {
  return serialize(async () => {
    const index = await loadArchives();
    const entry = index[sessionId];
    const directory = archiveDirectory();
    const names = new Set<string>([archiveFileName(sessionId)]);
    if (entry !== undefined) names.add(fileNameOf(entry, sessionId));
    for (const name of names) {
      deleteQuietly(new File(directory, name));
      deleteQuietly(new File(directory, '.' + name + '.part'));
      deleteQuietly(new File(directory, name + '.live.json'));
    }
    if (entry === undefined) return false;
    const next = { ...index };
    delete next[sessionId];
    await persist(next);
    return true;
  });
}

/** 批量删除（项目级「删除这个项目的离线档案」）。返回删掉的条数。 */
export async function deleteArchives(sessionIds: readonly string[]): Promise<number> {
  const unique = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return 0;
  return serialize(async () => {
    const index = await loadArchives();
    const directory = archiveDirectory();
    const next = { ...index };
    let removed = 0;
    for (const sessionId of unique) {
      const entry = next[sessionId];
      if (entry === undefined) continue;
      const names = new Set<string>([archiveFileName(sessionId), fileNameOf(entry, sessionId)]);
      for (const name of names) {
        deleteQuietly(new File(directory, name));
        deleteQuietly(new File(directory, '.' + name + '.part'));
        deleteQuietly(new File(directory, name + '.live.json'));
      }
      delete next[sessionId];
      removed += 1;
    }
    if (removed > 0) await persist(next);
    return removed;
  });
}

/** 清空全部离线档案（文件 + 索引项）。返回删掉的条数。 */
export async function deleteAllArchives(): Promise<number> {
  return serialize(async () => {
    const index = await loadArchives();
    const directory = archiveDirectory();
    let removed = 0;
    for (const [sessionId, entry] of Object.entries(index)) {
      const names = new Set<string>([archiveFileName(sessionId), fileNameOf(entry, sessionId)]);
      for (const name of names) {
        deleteQuietly(new File(directory, name));
        deleteQuietly(new File(directory, '.' + name + '.part'));
        deleteQuietly(new File(directory, name + '.live.json'));
      }
      removed += 1;
    }
    if (removed > 0) await persist({});
    return removed;
  });
}

/**
 * 把所有档案复制到用户选定的文件夹（设置页的「导出全部」）。
 *
 * 档案本身固定在 App 私有目录（追加写 + 断网读都要靠它），这里只做备份/搬运：
 * 一个会话一个 .jsonl，文件名和内部一样。失败的条目只计数，不影响其它。
 */
export async function exportArchives(directory: Directory): Promise<{ files: number; bytes: number; failed: number }> {
  const index = await loadArchives();
  const source = archiveDirectory();
  let files = 0;
  let bytes = 0;
  let failed = 0;
  for (const [sessionId, entry] of Object.entries(index)) {
    try {
      const name = fileNameOf(entry, sessionId);
      const from = new File(source, name);
      if (!from.exists) {
        failed += 1;
        continue;
      }
      const text = await from.text();
      let target: File;
      try {
        // SAF 目录（用户选的文件夹）需要显式建文件；file:// 目录直接写。
        target = directory.createFile(name, 'application/jsonl');
      } catch {
        target = new File(directory, name);
      }
      await target.write(text, { encoding: EncodingType.UTF8 });
      files += 1;
      bytes += entry.bytes;
    } catch {
      failed += 1;
    }
  }
  return { files, bytes, failed };
}

/** 只改索引里的少量字段（停止持续、标记截断、推进水位线）。文件不动。 */
export async function patchArchiveEntry(
  sessionId: string,
  patch: Partial<Pick<ArchiveEntry, 'mode' | 'truncated' | 'title' | 'projectId' | 'hostUpdatedAt' | 'followStopped'>>,
): Promise<ArchiveEntry | null> {
  return serialize(async () => {
    const index = await loadArchives();
    const current = index[sessionId];
    if (current === undefined) return null;
    const entry: ArchiveEntry = { ...current, ...patch, updatedAt: Date.now() };
    // 清标记时传 `followStopped: false`（JSON 里 false 会被 normalizeArchiveEntry 丢掉，
    // 所以不用特地删键；不传这个字段时 spread 会保留原值）。
    const next = { ...index, [sessionId]: entry };
    await persist(next);
    return entry;
  });
}

/** 关掉某个会话的「持续」（档案保留）。 */
export async function stopArchiveFollow(sessionId: string): Promise<ArchiveEntry | null> {
  return patchArchiveEntry(sessionId, { mode: 'snapshot' });
}

/**
 * 给旧档案补上 `hostUpdatedAt`（0.4.28 及以前的档案没有这个字段）。
 *
 * 这个字段是「电脑上有没有新内容没下」的判据；缺了就只能一直显示「已下载」。
 * 文件里每一行都有事件的宿主时间，所以读一次尾部就能还原，不需要联网。
 * 只在启动时跑一次，且只处理缺字段的条目。
 */
export async function backfillArchiveHostTimes(): Promise<ArchiveIndex> {
  return serialize(async () => {
    const index = await loadArchives();
    const missing = Object.entries(index).filter(([, entry]) => !((entry.hostUpdatedAt ?? 0) > 0));
    if (missing.length === 0) return index;
    const directory = archiveDirectory();
    const next = { ...index };
    let changed = false;
    for (const [sessionId, entry] of missing) {
      try {
        const file = new File(directory, fileNameOf(entry, sessionId));
        if (!file.exists) continue;
        const parsed = parseArchiveText(await file.text());
        let latest = 0;
        for (const event of parsed.events) {
          if (typeof event.time === 'number' && Number.isFinite(event.time) && event.time > latest) latest = event.time;
        }
        if (latest > 0) {
          next[sessionId] = { ...entry, hostUpdatedAt: latest };
          changed = true;
        }
      } catch {
        // 这一条读不出来就算了：下次启动再试。
      }
    }
    if (changed) await persist(next);
    return next;
  });
}

/** 有没有这个会话的档案（只查索引，不读文件）。 */
export async function hasArchive(sessionId: string): Promise<boolean> {
  const index = await loadArchives();
  return index[sessionId] !== undefined;
}

/** 事件列表里 `seq > lastSeq` 的部分（store 在追加前预过滤，减少排队时的重复计算）。 */
export function newerEvents(lastSeq: number, events: readonly unknown[]): SessionEvent[] {
  return newArchiveEvents(lastSeq, events);
}
