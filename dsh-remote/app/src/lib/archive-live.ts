/**
 * archive-live.ts - 回合还在跑时，把已经显示出来的助手文字先存下来。
 *
 * DSH 的 `assistant/message` 事件要等这次模型输出结束才写进会话日志；
 * 在那之前能看到的内容只存在于 `agent/assistant-stream` 的逐块 frame 里。
 * 「持续下载」如果只等事件，用户在电脑上看着一个字一个字出来，手机上的
 * 离线档案却要到整轮结束才动；用户 2026-12-18 要求把这些已经出现的内容
 * 提前下下来。
 *
 * 这里只做两件纯逻辑：
 *  - 把 assistant stream 累积成「当前正在输出的文字」；
 *  - 把这段文字包装成一个只用于阅读的合成 `assistant/message` 事件。
 *
 * 真正的落盘在 archives.ts 的 `.live.json` 旁路文件里。为什么不直接往
 * JSONL 追加合成的 assistant/message？因为最终的真事件到达后那条合成事件
 * 必须消失，而 JSONL 是只追加的；旁路文件可以原子重写/删除，不污染事件
 * 序列，也不会让 `lastSeq` 提前越过还没落盘的真实事件。
 */

import { applyAssistantFrame, streamingFromSnapshot } from './state-updates.ts';
import type { AssistantStreamFrame, SessionEvent, StreamingState } from './types.ts';

/** 当前正在输出的助手文字（只留可见正文，不存思考内容）。 */
export interface ArchiveLiveState {
  attemptId: string;
  /** 这次 attempt 开始前，会话日志里最后一个 durable event 的 seq。 */
  startedAfterSeq: number;
  text: string;
  /** 收到 end 只表示模型流结束；最终 assistant/message 可能还没到。 */
  active: boolean;
  updatedAt?: number;
}

/** 落盘的旁路文件形状。 */
export interface ArchiveLiveFile extends ArchiveLiveState {
  version: 1;
  updatedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function liveTextFrom(streaming: StreamingState): string {
  return typeof streaming.text === 'string' ? streaming.text : '';
}

/**
 * 订阅刚打开时，DSH 会带一份 in-flight attempt 的 baseline。
 * 形状见 state-updates.ts#streamingFromSnapshot 和 DSH 的
 * `SessionAssistantStreamAccumulator`：`{ activeAttempt: { attemptId,
 * startedAfterSeq, stream: [...] } }`。
 */
export function liveFromSnapshot(value: unknown): ArchiveLiveState | null {
  if (!isRecord(value)) return null;
  const attempt = value.activeAttempt;
  if (!isRecord(attempt) || typeof attempt.attemptId !== 'string' || attempt.attemptId.length === 0) return null;
  const startedAfterSeq = finiteNumber(attempt.startedAfterSeq) ?? -1;
  const streaming = streamingFromSnapshot(value);
  if (!streaming.attemptId) return null;
  return {
    attemptId: attempt.attemptId,
    startedAfterSeq,
    text: liveTextFrom(streaming),
    active: true,
  };
}

/**
 * 一块 assistant frame -> 新的「正在输出」状态。
 *
 * - start 清空正文，并记下这次 attempt 开始时的 durable 水位；
 * - chunk 只累积 text-delta（思考内容按档案规则不存）；
 * - end 保留最后一段文字，等真正的 assistant/message 事件来替换；
 * - 连接中途重连、没有 start 时，从 baseline 或第一块文字恢复。
 */
export function applyLiveFrame(
  previous: ArchiveLiveState | null | undefined,
  frame: AssistantStreamFrame | null | undefined,
): ArchiveLiveState | null {
  if (!isRecord(frame) || typeof frame.type !== 'string') return previous ?? null;

  const previousAttemptId = previous?.attemptId;
  const frameAttemptId =
    typeof frame.attemptId === 'string' && frame.attemptId.length > 0
      ? frame.attemptId
      : typeof (frame as { attempt?: unknown }).attempt === 'string'
        ? (frame as { attempt: string }).attempt
        : undefined;
  const attemptId = frameAttemptId ?? previousAttemptId ?? '';

  if (frame.type === 'end') {
    // 没有正在进行的 attempt 时 end 不产生任何东西：尤其不能在最终事件
    // 已经把旁路清掉以后，用一个迟到的 end 又把空状态建回来。
    if (previous === null || previous === undefined) return null;
    return { ...previous, active: false };
  }

  if (frame.type === 'start') {
    const startedAfterSeq =
      finiteNumber((frame as { startedAfterSeq?: unknown }).startedAfterSeq)
      ?? previous?.startedAfterSeq
      ?? -1;
    return {
      attemptId: attemptId || previousAttemptId || 'live',
      startedAfterSeq,
      text: '',
      active: true,
    };
  }

  const baseState: StreamingState = previous === undefined || previous === null
    ? { attemptId, text: '', reasoning: '', active: true }
    : { attemptId: previous.attemptId, text: previous.text, reasoning: '', active: previous.active };
  let next = applyAssistantFrame(baseState, frame);

  // 没收到 start 就换了 attemptId：旧正文属于上一次输出，不能接到新输出前面。
  if (
    previous !== null && previous !== undefined &&
    attemptId.length > 0 && previous.attemptId.length > 0 &&
    attemptId !== previous.attemptId &&
    frame.type !== 'start'
  ) {
    next = applyAssistantFrame({ attemptId, text: '', reasoning: '', active: true }, frame);
  }

  const startedAfterSeq = previous?.startedAfterSeq
    ?? finiteNumber((frame as { startedAfterSeq?: unknown }).startedAfterSeq)
    ?? -1;
  return {
    attemptId: next.attemptId || attemptId || previousAttemptId || 'live',
    startedAfterSeq,
    text: liveTextFrom(next),
    active: true,
  };
}

/** 旁路文件 -> 状态；坏 JSON / 缺字段 / 非法值一律当没有。 */
export function parseArchiveLive(raw: string | null | undefined): ArchiveLiveFile | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== 1) return null;
  if (typeof parsed.attemptId !== 'string' || parsed.attemptId.length === 0) return null;
  const startedAfterSeq = finiteNumber(parsed.startedAfterSeq);
  const updatedAt = finiteNumber(parsed.updatedAt);
  if (startedAfterSeq === undefined || updatedAt === undefined || updatedAt <= 0) return null;
  if (typeof parsed.text !== 'string' || typeof parsed.active !== 'boolean') return null;
  return {
    version: 1,
    attemptId: parsed.attemptId,
    startedAfterSeq,
    text: parsed.text,
    active: parsed.active,
    updatedAt,
  };
}

/** 状态 -> 落盘旁路文件。 */
export function toArchiveLiveFile(state: ArchiveLiveState, now: number): ArchiveLiveFile | null {
  if (typeof state.attemptId !== 'string' || state.attemptId.length === 0) return null;
  if (typeof state.text !== 'string' || state.text.trim().length === 0) return null;
  const updatedAt = now > 0 ? now : Date.now();
  return {
    version: 1,
    attemptId: state.attemptId,
    startedAfterSeq: Number.isFinite(state.startedAfterSeq) ? state.startedAfterSeq : -1,
    text: state.text,
    active: state.active === true,
    updatedAt,
  };
}

/**
 * 这些 durable 事件已经证明旁路里的 attempt 结束了。
 *
 * 只看「比 attempt 开始水位更晚」的事件：如果用户很快又开始了下一条
 * attempt，旧事件迟到了也不能把新 attempt 的文字删掉。
 */
export function liveArchiveIsStale(
  state: ArchiveLiveState | null | undefined,
  events: readonly unknown[] | null | undefined,
): boolean {
  if (state === null || state === undefined) return true;
  if (!Array.isArray(events) || events.length === 0) return false;
  for (const raw of events) {
    if (!isRecord(raw) || typeof raw.type !== 'string') continue;
    const seq = finiteNumber(raw.seq);
    if (seq === undefined || seq <= state.startedAfterSeq) continue;
    if (
      raw.type === 'assistant/message' || raw.type === 'assistant/attempt' ||
      raw.type === 'turn/end' || raw.type === 'turn/start'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 把正在输出的文字做成一条合成事件，供 buildTranscript 离线渲染。
 *
 * seq 用最后一个已存事件的 `+0.5`：它排在已有 durable 事件之后，又不会
 * 冒充真实事件的整数 seq。`assistant/message` 的正文比工具调用更容易被
 * 阅读，尾部会由 `liveArchiveIsStale` 在真事件存在时丢弃。
 */
export function archiveLiveEvent(state: ArchiveLiveState, afterSeq: number): SessionEvent | null {
  if (state.text.trim().length === 0) return null;
  const seq = Number.isFinite(afterSeq) ? afterSeq + 0.5 : Number.MAX_SAFE_INTEGER - 0.5;
  return {
    type: 'assistant/message',
    seq,
    ...(typeof state.updatedAt === 'number' && state.updatedAt > 0 ? { time: state.updatedAt } : {}),
    data: {
      message: {
        id: 'live-' + state.attemptId,
        role: 'assistant',
        content: [{ type: 'text', text: state.text }],
      },
    },
  } as SessionEvent;
}
