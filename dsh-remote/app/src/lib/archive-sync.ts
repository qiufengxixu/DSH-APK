/**
 * archive-sync.ts - 从宿主把事件「拉」进档案的两条路径。
 *
 * 只依赖一个注入的 `history()` 回调（协议 3.6 `GET /v1/sessions/:id/history`），
 * 所以这两个函数可以在 `node --test` 里用假的 history 跑完，不需要网络、不需要
 * store、也不需要 React Native。
 *
 * 1. `fetchSnapshot` —— 快照下载：从最新一页开始，`beforeSeq = cursor - 1` 往前
 *    翻，直到没有更早的 / 达到字节上限 / 用户取消。结果按 seq 升序，超出上限时
 *    保留**最新**的部分并标记 truncated。
 * 2. `fetchIncrement` —— 持续模式补齐：只取 `seq > lastSeq` 的部分。协议没有
 *    `afterSeq`，所以从最新页往回翻，直到翻到与 lastSeq 接上（或翻页预算用完，
 *    此时 gap=true：中间有一段时间没记上，界面提示「建议重新下载快照」）。
 */

import {
  ARCHIVE_SESSION_LIMIT,
  fitNewestLines,
  mergeArchiveEvents,
  newArchiveEvents,
  toArchiveLines,
  type ArchiveImageMap,
  type ArchiveLine,
} from './archive-format.ts';
import type { SessionEvent } from './types.ts';

/**
 * 把这一批事件里「看得见的图片」的字节取回来（实现见 archive-images.ts / store）。
 *
 * 放在这里当参数，是因为 archive-sync 只该管翻页：取图要联网、要取消、要按
 * attachmentId 去重，属于调用方的事。返回空 map = 这一次没有图可内联。
 */
export type ArchiveImageResolver = (events: readonly SessionEvent[]) => Promise<ArchiveImageMap>;

/** 一次下载里图片取不到（或调用方没提供）就当没有图，绝不让档案下载失败。 */
async function resolveImages(
  resolver: ArchiveImageResolver | undefined,
  events: readonly SessionEvent[],
): Promise<ArchiveImageMap> {
  if (resolver === undefined || events.length === 0) return {};
  try {
    return await resolver(events);
  } catch {
    return {};
  }
}

/** history 回调的结构形状（`RemoteClient.history` 可以直接传进来）。 */
export interface HistoryPageLike {
  records?: unknown;
  cursor?: number | null;
  hasMore?: boolean;
}

export type HistoryFn = (
  sessionId: string,
  options: { beforeSeq?: number; maxMessages?: number },
) => Promise<HistoryPageLike>;

/** 一页要多少条消息：插件默认 100、上限 500，这里要 200（页数少、单页不至于太大）。 */
export const SNAPSHOT_PAGE_MESSAGES = 200;

/**
 * 增量补齐一页要多少条消息。
 *
 * 200 条消息的一页实测可到 5 MB 明文，哪怕只补一条新消息也要把整页拉回来
 * （协议没有 afterSeq），每次都会把手机 JS 线程冻住约一秒。自动追更通常
 * 只差几条消息，先用小页；真落后很多时多翻几页，并配合插件的 256 KB
 * 响应预算，把单次解码压在可接受的范围内。
 */
export const INCREMENT_PAGE_MESSAGES = 20;

/** 翻页上限，兜住「宿主一直返回不重复但也没有更早内容」的病态情况。 */
export const SNAPSHOT_MAX_PAGES = 120;

/** 增量补齐最多翻 80 页（小页时仍有足够覆盖），避免长期离线后的假缺口。 */
export const INCREMENT_MAX_PAGES = 80;

export interface SnapshotProgress {
  pages: number;
  events: number;
  bytes: number;
  newestSeq?: number;
  oldestSeq?: number;
  /** 0–1，按 seq 估算（0.95 封顶，剩下的留给写入阶段）。 */
  percent: number;
}

export interface SnapshotOptions {
  maxMessages?: number;
  byteBudget?: number;
  maxPages?: number;
  onPage?: (progress: SnapshotProgress) => void;
  /** 取消标记：每翻一页前检查一次（对象身份不变，调用方直接改 .cancelled）。 */
  signal?: { cancelled: boolean };
  /** 取图片字节：给了才会把图内联进档案，字节也就计进 `byteBudget`。 */
  images?: ArchiveImageResolver;
}

export interface SnapshotResult {
  events: SessionEvent[];
  items: ArchiveLine[];
  bytes: number;
  truncated: boolean;
  cancelled: boolean;
  pages: number;
  newestSeq?: number;
  oldestSeq?: number;
}

export interface IncrementOptions {
  maxMessages?: number;
  maxPages?: number;
  signal?: { cancelled: boolean };
  /** 取图片字节：新出现的图在增量补齐时也要下（0.4.81）。 */
  images?: ArchiveImageResolver;
}

export interface IncrementResult {
  events: SessionEvent[];
  items: ArchiveLine[];
  /** true = 中间缺了一段（翻页预算用完还没接上 lastSeq）。 */
  gap: boolean;
  cancelled: boolean;
  pages: number;
}

function recordsToEvents(records: unknown): SessionEvent[] {
  if (!Array.isArray(records)) return [];
  const events: unknown[] = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    events.push((record as { event?: unknown }).event);
  }
  // mergeArchiveEvents 负责校验形状、按 seq 排序去重。
  return mergeArchiveEvents(events);
}

function minSeq(events: readonly SessionEvent[]): number | undefined {
  let value: number | undefined;
  for (const event of events) {
    const seq = event.seq;
    if (typeof seq !== 'number' || !Number.isFinite(seq)) continue;
    if (value === undefined || seq < value) value = seq;
  }
  return value;
}

function maxSeq(events: readonly SessionEvent[]): number | undefined {
  let value: number | undefined;
  for (const event of events) {
    const seq = event.seq;
    if (typeof seq !== 'number' || !Number.isFinite(seq)) continue;
    if (value === undefined || seq > value) value = seq;
  }
  return value;
}

function sumBytes(items: readonly ArchiveLine[]): number {
  let total = 0;
  for (const item of items) total += item.bytes;
  return total;
}

/**
 * 下一頁的「包含式边界」：本页最早 seq，没有就退回宿主给的 cursor。
 * 协议 3.6：继续往前翻要传 `beforeSeq = boundary - 1`。
 */
function pageBoundary(events: readonly SessionEvent[], cursor: number | null | undefined): number | undefined {
  const oldest = minSeq(events);
  if (oldest !== undefined) return oldest;
  return typeof cursor === 'number' && Number.isFinite(cursor) ? cursor : undefined;
}

/**
 * 进度估算。
 *
 * 宿主不告诉客户端「这个会话一共有多少事件」，但 DSH 的 seq 是从 1 开始连续递增的，
 * 所以「已经翻到 seq = oldest」时，走完的比例约等于 `1 - oldest/newest`。
 * 只用来画一根进度条，封顶 0.95 —— 最后 5% 留给写盘，免得条子满格却还没结束。
 */
export function estimatePercent(oldestSeq: number | undefined, newestSeq: number | undefined): number {
  if (oldestSeq === undefined || newestSeq === undefined) return 0;
  if (!Number.isFinite(oldestSeq) || !Number.isFinite(newestSeq) || newestSeq <= 0) return 0;
  const reached = Math.min(1, Math.max(0, (newestSeq - oldestSeq + 1) / newestSeq));
  return Math.min(0.95, Math.max(0, reached));
}

/** 快照下载：往前翻到最早，按 seq 升序返回（超限时保留最新的一段）。 */
export async function fetchSnapshot(
  history: HistoryFn,
  sessionId: string,
  options: SnapshotOptions = {},
): Promise<SnapshotResult> {
  const maxMessages = options.maxMessages ?? SNAPSHOT_PAGE_MESSAGES;
  const budget = options.byteBudget ?? ARCHIVE_SESSION_LIMIT;
  const maxPages = options.maxPages ?? SNAPSHOT_MAX_PAGES;
  const collected: SessionEvent[] = [];
  let before: number | undefined;
  let pages = 0;
  let bytes = 0;
  let truncated = false;
  let cancelled = false;
  let newestSeq: number | undefined;
  /** 上一页之后还有更早的内容（用来区分「翻完了」和「翻到页数上限」）。 */
  let more = false;

  while (pages < maxPages) {
    if (options.signal?.cancelled) {
      cancelled = true;
      break;
    }
    const page = await history(sessionId, {
      maxMessages,
      ...(before === undefined ? {} : { beforeSeq: before }),
    });
    pages += 1;
    const events = recordsToEvents(page?.records);
    if (events.length === 0) break;
    // 这一页还没确认「后面还有」；只有真的要再翻一页时才置回 true。
    more = false;
    collected.push(...events);
    bytes += sumBytes(toArchiveLines(events, await resolveImages(options.images, events)));
    newestSeq ??= maxSeq(events);
    const oldestSeq = minSeq(events);
    options.onPage?.({
      pages,
      events: collected.length,
      bytes,
      ...(newestSeq === undefined ? {} : { newestSeq }),      ...(oldestSeq === undefined ? {} : { oldestSeq }),
      percent: estimatePercent(oldestSeq, newestSeq),
    });
    // 先量字节再决定要不要继续翻：翻到 8 MB 就该停，别把整段历史都拉下来。
    // 「无上限」时 budget 是 Infinity，`bytes >= Infinity` 永远为假，得显式排除，
    // 否则 `Infinity >= Infinity` 会当场把第一页判成超限（0.4.71 实测）。
    if (Number.isFinite(budget) && bytes >= budget) {
      truncated = true;
      break;
    }
    if (page?.hasMore !== true) break;
    const boundary = pageBoundary(events, page?.cursor);
    if (boundary === undefined || boundary <= 1) break;
    before = boundary - 1;
    // 真的还有下一页要翻：如果下一轮被 `maxPages` 挡住，这份快照就是不全的，
    // 必须标成截断，否则界面不显示「已截断」，用户会以为整段都在（0.4.71）。
    more = true;
  }

  if (cancelled) {
    // 取消时什么都不返回：调用方不该有机会把半份快照写进档案。
    return { events: [], items: [], bytes: 0, truncated: false, cancelled: true, pages };
  }
  // 页数用完了、但宿主还有更早的内容：这份快照不全，标成截断。
  if (more) truncated = true;
  const merged = mergeArchiveEvents(collected);
  // 图片字节要一起算进 `bytes`：同一张图只在第一次问（resolver 自带 cache），所以
  // 这里再问一遍整批事件也不会重复下载。
  let items = toArchiveLines(merged, await resolveImages(options.images, merged));
  let total = sumBytes(items);
  if (total > budget) {
    // 最后一页可能一次越过上限，这里再裁一次，保留最新的记录。
    items = fitNewestLines(items, budget);
    total = sumBytes(items);
    truncated = true;
  }
  const kept = new Set<number>();
  for (const item of items) if (item.seq !== undefined) kept.add(item.seq);
  const events = merged.filter((event) => typeof event.seq === 'number' && kept.has(event.seq));
  return {
    events,
    items,
    bytes: total,
    truncated,
    cancelled,
    pages,
    ...(maxSeq(events) === undefined ? {} : { newestSeq: maxSeq(events) }),
    ...(minSeq(events) === undefined ? {} : { oldestSeq: minSeq(events) }),
  };
}

/** 增量补齐：只返回 `seq > lastSeq` 的事件；接不上时 gap=true。 */
export async function fetchIncrement(
  history: HistoryFn,
  sessionId: string,
  lastSeq: number,
  options: IncrementOptions = {},
): Promise<IncrementResult> {
  const maxMessages = options.maxMessages ?? INCREMENT_PAGE_MESSAGES;
  const maxPages = options.maxPages ?? INCREMENT_MAX_PAGES;
  const anchor = typeof lastSeq === 'number' && Number.isFinite(lastSeq) ? lastSeq : Number.NEGATIVE_INFINITY;
  const collected: SessionEvent[] = [];
  let before: number | undefined;
  let pages = 0;
  let cancelled = false;
  let reached = false;

  while (pages < maxPages) {
    if (options.signal?.cancelled) {
      cancelled = true;
      break;
    }
    const page = await history(sessionId, {
      maxMessages,
      ...(before === undefined ? {} : { beforeSeq: before }),
    });
    pages += 1;
    const events = recordsToEvents(page?.records);
    if (events.length === 0) {
      // 已经翻到会话开头，当然接上了。
      reached = true;
      break;
    }
    collected.push(...events);
    const oldest = minSeq(events);
    if (oldest !== undefined && oldest <= anchor + 1) {
      reached = true;
      break;
    }
    if (page?.hasMore !== true) {
      reached = true;
      break;
    }
    const boundary = pageBoundary(events, page?.cursor);
    if (boundary === undefined || boundary <= 1) {
      reached = true;
      break;
    }
    before = boundary - 1;
  }

  const gap = !reached && !cancelled && collected.length > 0;
  if (cancelled) return { events: [], items: [], gap: false, cancelled: true, pages };
  const events = newArchiveEvents(anchor, collected);
  return { events, items: toArchiveLines(events, await resolveImages(options.images, events)), gap, cancelled, pages };
}
