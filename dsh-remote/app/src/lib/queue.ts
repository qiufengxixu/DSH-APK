/**
 * queue.ts - pure helpers for the queued-message strip.
 *
 * The plugin (0.3.6) returns `QueueItem[]` from GET/POST /v1/sessions/:id/queue
 * and also embeds the same list in SSE `state` frames. Everything here is
 * tolerant: a malformed or older payload yields no items instead of throwing.
 */

import type { QueueItem } from './types';

/** Rows the strip shows before it collapses. */
export const QUEUE_COLLAPSED_ROWS = 3;

/** Longest single-line preview of a queued message. */
export const QUEUE_TEXT_MAX = 40;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Normalizes one payload entry; undefined when it cannot be identified. */
function readItem(raw: unknown): QueueItem | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const itemId = typeof record.itemId === 'string' ? record.itemId : '';
  if (!itemId) return undefined;
  const text = typeof record.text === 'string' ? record.text : '';
  const images = count(record.images);
  if (!text.trim() && images === 0) return undefined;
  return {
    itemId,
    target: record.target === 'next-step' ? 'next-step' : 'next-turn',
    text,
    images,
    time: typeof record.time === 'number' && Number.isFinite(record.time) && record.time > 0 ? record.time : null,
  };
}

/** Tolerant read of a queue array (from the REST payload or a state frame). */
export function readQueueItems(value: unknown): QueueItem[] {
  if (!Array.isArray(value)) return [];
  const items: QueueItem[] = [];
  for (const raw of value) {
    const item = readItem(raw);
    if (item) items.push(item);
  }
  return items;
}

/** One-line preview of a queued message: its text, or 「图片 ×N」. */
export function queueItemLabel(item: QueueItem | null | undefined, max = QUEUE_TEXT_MAX): string {
  if (!item) return '';
  const text = (item.text ?? '').replace(/\s+/g, ' ').trim();
  if (text) return text.length <= max ? text : text.slice(0, Math.max(1, max - 1)) + '…';
  return item.images > 0 ? '图片 ×' + item.images : '（空消息）';
}

/** 「排队中 3 条」 (header of the strip). */
export function queueHeaderLabel(total: number): string {
  return '排队中 ' + Math.max(0, total) + ' 条';
}

/**
 * The chip a steered row shows in place of 「提前」.
 *
 * 它说的是**真的在等什么**：DSH 已经把这条消息绑进了下一步（next-step），要等当前
 * 这一步结束才注入。旧文案「待插入」容易被读成「已经插入了、只是显示没跟上」
 * （用户 2026-12-10 连着两次以为这里有 bug）。真正注入的那一刻，宿主会发一条
 * `agent/inbox/spliced`（`removedCount: 1`），那一行当场消失，不会停在这里。
 */
export const QUEUE_STEERED_LABEL = '下一步插入';

/**
 * The chip a row shows once its message is already in the conversation.
 *
 * 「待插入」 = 宿主把它绑到了下一步，还在等那一步；「已插入」 = 这一步已经把它
 * 放进对话里了（手机上能看到那条用户消息），宿主只是还没把它从队列里摘掉。
 */
export const QUEUE_INSERTED_LABEL = '已插入';

/**
 * True once the message is bound to the running turn's next step.
 *
 * Steering a queued message does not always remove it: DSH keeps the row and
 * flips its target to `next-step`, so the host injects it at the next step on
 * its own. Leaving 「提前」 on such a row made a successful steer look like a tap
 * that did nothing, which is why the strip has to show the new state.
 */
export function queueItemSteered(item: QueueItem | null | undefined): boolean {
  return item?.target === 'next-step';
}

/**
 * Drops the row a landed user message already represents.
 *
 * A steered message keeps its queue row (`target: next-step`) until the host
 * actually injects it; the `user/message` event that follows carries the same
 * message id, so the strip can clear itself the moment the bubble appears
 * instead of waiting for the next turn boundary to refresh the queue.
 */
export function dropQueueItem(items: QueueItem[], itemId: string | undefined): QueueItem[] {
  if (!itemId) return items;
  const next = items.filter((item) => item.itemId !== itemId);
  return next.length === items.length ? items : next;
}

/**
 * A user message that already landed in the open transcript.
 *
 * `id` is `data.id`（DSH 的消息 id，和排队行同一个）；老宿主没有它，就只剩文字
 * 和宿主时间可用。
 */
export interface LandedUser {
  id?: string;
  text: string;
  time: number;
}

/** 比较用的文字：换行/连续空格折成一个空格，去首尾空白。 */
function normalizeText(text: string): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Which queued rows have already been inserted into the conversation.
 *
 * 为什么不能只按 id 判：插件用 Agent inbox 里的 `message.id` 当 itemId，而注入
 * 那一刻的 `user/message` 事件有时**只有** `source.rpcId`（没有 `data.id`），两个
 * id 对不上；于是消息已经出现在对话里，队列行还挂着「待插入」，要等到 turn/end
 * 才消失（用户 2026-12-10 实测：电脑端已经显示那条插入的对话，手机端还是待插入）。
 * 所以再加一条文字判据：同一条对话里刚落地的用户消息，文字一样、时间不早于排队
 * 时间，就是它。两条都要求时间顺序，避免把一条历史上文字相同的消息当成这条。
 *
 * `previous` 里已经标记过的行会保留（宿主摘除之前一直显示「已插入」），已经不在
 * 队列里的标记自动作废。
 */
export function insertedQueueItems(
  items: readonly QueueItem[],
  landed: readonly LandedUser[],
  previous: readonly string[] = [],
): string[] {
  const rows = Array.isArray(items) ? items : [];
  const messages = Array.isArray(landed) ? landed : [];
  const marked = new Set(previous.filter((id) => rows.some((item) => item.itemId === id)));
  for (const item of rows) {
    if (marked.has(item.itemId)) continue;
    const rowText = normalizeText(item.text ?? '');
    const landedMatch = messages.some((message) => {
      if (message.id !== undefined && message.id.length > 0 && message.id === item.itemId) return true;
      if (rowText.length === 0 || normalizeText(message.text) !== rowText) return false;
      // 时间顺序：注入的消息不可能比排队的消息更早。
      if (!(item.time !== null && item.time !== undefined)) return true;
      return message.time >= item.time - 5000;
    });
    if (landedMatch) marked.add(item.itemId);
  }
  return rows.map((item) => item.itemId).filter((id) => marked.has(id));
}

/** 这一行是不是已经插进对话了。 */
export function queueItemInserted(item: QueueItem | null | undefined, inserted: readonly string[]): boolean {
  if (!item) return false;
  return inserted.includes(item.itemId);
}

/**
 * One inbox message from an `agent/inbox/spliced` payload -> a strip row.
 *
 * 和插件 `queueSnapshot()` 读 inbox 的规则一模一样（`message.id` + 文字块 +
 * 图片块数量 + `message.time`），这样「事件推来的行」和「REST 拉来的行」长得一样。
 */
export function inboxQueueItem(raw: unknown, target: QueueItem['target']): QueueItem | undefined {
  const record = asRecord(raw);
  if (!record || typeof record.id !== 'string' || record.id.length === 0) return undefined;
  const parts = Array.isArray(record.content) ? record.content : [];
  const texts: string[] = [];
  let images = 0;
  for (const part of parts) {
    const block = asRecord(part);
    if (!block) continue;
    if (block.type === 'image') images += 1;
    else if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
  }
  const text = texts.join('\n');
  if (text.trim().length === 0 && images === 0) return undefined;
  return {
    itemId: record.id,
    target,
    text,
    images,
    time: typeof record.time === 'number' && Number.isFinite(record.time) && record.time > 0 ? record.time : null,
  };
}

/**
 * 队列的实时镜像：`agent/inbox/spliced` -> 新的队列数组。
 *
 * DSH 把 inbox 的每次变化都发成这个事件：
 * `{ target: 'next-turn' | 'next-step', start, removedCount?, inserted?: message[] }`
 * —— `start` 是在这一组里的下标，先在那儿拿掉 `removedCount` 条，再插进 `inserted`。
 * 消息被插进这一轮时发的是「`removedCount: 1`、`inserted` 为空」，也就是「上一条
 * 排队消息已经进去了」。
 *
 * 为什么必须听它（用户 2026-12-10 两次反馈「还显示待插入」）：App 以前只在
 * `user/message` / `turn/end` 之后重读一次 REST 队列，宿主摘除 inbox 项和注入之间
 * 有个空窗，重读常常还能读到那一行，于是一直挂到这一轮结束。事件是宿主自己发的，
 * 就地改不会有这个空窗。
 *
 * 返回 `undefined` 表示这不是一条能识别的 spliced 事件（调用方走原来的路）。
 */
export function spliceQueueItems(items: readonly QueueItem[], data: unknown): QueueItem[] | undefined {
  const record = asRecord(data);
  if (!record) return undefined;
  const target = record.target === 'next-step' ? 'next-step' : record.target === 'next-turn' ? 'next-turn' : undefined;
  if (target === undefined) return undefined;
  const rawStart = typeof record.start === 'number' && Number.isFinite(record.start) ? Math.floor(record.start) : 0;
  const removed = count(record.removedCount);
  const incoming = (Array.isArray(record.inserted) ? record.inserted : [])
    .map((message) => inboxQueueItem(message, target))
    .filter((item): item is QueueItem => item !== undefined);
  const mine = (Array.isArray(items) ? items : []).filter((item) => item.target === target);
  const rest = (Array.isArray(items) ? items : []).filter((item) => item.target !== target);
  // 下标只在这个目标的那一组里数；宿主比我们多几条时（例如中途才打开会话）就把
  // 起点收到末尾，至少不丢新插进来的那几条。
  const from = Math.min(Math.max(0, rawStart), mine.length);
  mine.splice(from, Math.min(removed, mine.length - from), ...incoming);
  const nextTurn = target === 'next-turn' ? mine : rest.filter((item) => item.target === 'next-turn');
  const nextStep = target === 'next-step' ? mine : rest.filter((item) => item.target === 'next-step');
  return [...nextTurn, ...nextStep];
}

/** Rows the strip renders: the first `QUEUE_COLLAPSED_ROWS` unless expanded. */
export function visibleQueueItems(
  items: readonly QueueItem[],
  expanded: boolean,
  limit = QUEUE_COLLAPSED_ROWS,
): QueueItem[] {
  const rows = Array.isArray(items) ? items : [];
  return expanded ? [...rows] : rows.slice(0, Math.max(0, limit));
}

/** 「展开全部 5 条」 / 「收起」 (the strip's footer action). */
export function queueExpandLabel(total: number, expanded: boolean): string {
  return expanded ? '收起' : '展开全部 ' + Math.max(0, total) + ' 条';
}
