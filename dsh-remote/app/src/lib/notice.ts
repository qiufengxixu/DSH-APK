/**
 * notice.ts - 把电脑端的报错搬到手机端。
 *
 * 背景（用户 2026-12-10：「app 无法显示电脑端报错」）：DSH 在桌面上会把「这一轮失败」
 * 「模型限流，正在重试 2/5」这类事情显示在对话里，而它们的载体是**普通会话事件**：
 *
 *   - `turn/end` 且 `data.reason.kind !== "completed"`：`reason.error = { message, code }`；
 *   - `llm/retry`：`data.failure = { message, code }` + `retry / maxRetries / delayMs`。
 *
 * App 的 transcript 以前把这两个类型走到 `default: break` 里丢掉了，所以手机上只看到
 * 「运行中」一直转，或者一轮突然结束什么都没有。这里把事件翻译成一行可读的提示，
 * 渲染交给 `components/chat/notice-row.tsx`。
 *
 * 为什么要"拆文案"：DSH 的 `failure.message` 常常是
 *   `429: {"message":"upstream rate limit reached … - {\"code\":6004,\"msg\":\"您的使用量已超出频率限制…\"}","type":"rate_limit_error",…}`
 * 直接把这一坨塞给用户没有意义。这里剥掉 HTTP 前缀、解析外层 JSON、再取内层
 * `msg`（中文原文），最后才截断。
 *
 * 再加一层「原因」：`failureReason()` 按 `code` + 关键词把报错归成「限流 / 余额不足 /
 * Key 无效 / 超时 / 网络不通 / 服务端故障…」，能从 `retry_after` 或中文原文的
 * 「…重置」时刻里读出恢复时间的，就写成「限流，约 10 小时后恢复」（0.4.68，
 * 用户 2026-12-10：「能识别到模型报错是什么原因吗，不花费 token 那种」）。
 */

export type NoticeTone = 'error' | 'warn' | 'info';

export interface NoticeDraft {
  id: string;
  tone: NoticeTone;
  title: string;
  /** 归类出来的原因（「限流」「余额不足」…），渲染在标题后面。 */
  reason?: string;
  detail?: string;
  /** DSH 的错误码（RATE_LIMIT / SERVER / TIMEOUT…），有就单独显示。 */
  code?: string;
  time: number;
}

/** 一行细节最多这么长，再长就截断（完整内容还能在电脑端看）。 */
export const NOTICE_DETAIL_MAX = 240;

/**
 * 报错原因的归类结果（纯本地规则，不花 token、不联网）。
 *
 * 手机的报错行如果只写「这一轮失败」，用户还是得回电脑看日志；DSH 的 `code` 和
 * `failure.message` 里其实一直带着原因（RATE_LIMIT / 429 / quota / timeout…），
 * 本地按关键词归类就能直接写出「限流」「余额不足」「服务端故障」这类结论。
 */
export interface FailureReason {
  /** 一句话原因，例如「限流」「Key 无效」「服务端故障」。 */
  label: string;
  /** 有恢复时间时的补充，例如「约 10 小时后恢复」。 */
  recovery?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 从一段「… - {"code":…,"msg":"…"}」里取出最有用的那句人话。 */
function innerMessage(text: string): string {
  const start = text.indexOf('{');
  if (start < 0) return text;
  try {
    const parsed = asRecord(JSON.parse(text.slice(start)));
    if (!parsed) return text;
    const msg = asString(parsed.msg) || asString(parsed.message) || asString(parsed.error);
    return msg.length > 0 ? msg : text;
  } catch {
    return text;
  }
}

/**
 * `failure.message` → 一句能读的话。
 *
 * 顺序：去掉 `429: ` 前缀 → 若整段是 JSON 取 `message` → 若那句里还嵌着 JSON 取内层
 * `msg`（WorkBuddy 的中文原文就在这里）→ 压掉多余空白 → 超长截断。
 */
export function humanizeFailure(message: unknown): string {
  let text = asString(message).trim();
  if (text.length === 0) return '';
  text = text.replace(/^\d{3}:\s*/, '');
  if (text.startsWith('{')) {
    try {
      const parsed = asRecord(JSON.parse(text));
      const outer = parsed === undefined ? '' : asString(parsed.message);
      if (outer.length > 0) text = outer;
    } catch {
      // 不是合法 JSON（常见：尾巴被截断）：原样往下走。
    }
  }
  text = innerMessage(text);
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > NOTICE_DETAIL_MAX ? text.slice(0, NOTICE_DETAIL_MAX - 1) + '…' : text;
}

/** `failure = { message, code }` → { detail, code }（都可能是空）。 */
export function failureParts(failure: unknown): { detail: string; code: string } {
  const record = asRecord(failure);
  if (!record) return { detail: '', code: '' };
  return {
    detail: humanizeFailure(record.message),
    code: asString(record.code).trim(),
  };
}

/**
 * 从报错文本里读出「多久之后能恢复」（秒）。
 *
 * 上游各家写法不一样，这里按出现频率依次试：JSON 里的 `retry_after`、
 * 「resumes in 36039s」、「retry in 36040s」、以及 WorkBuddy 中文原文里的
 * 「将在 2026-11-25 00:10:19 UTC+8 重置」。都没有就返回 undefined（宁可不写）。
 */
export function recoverySeconds(text: string, nowMs: number): number | undefined {
  const raw = asString(text);
  if (raw.length === 0) return undefined;
  const json = /retry_after\\?"?\s*[:=]\s*(\d+)/.exec(raw);
  if (json) return clampSeconds(Number(json[1]));
  const resumes = /resumes in (\d+)\s*s/i.exec(raw) ?? /retry in (\d+)\s*s/i.exec(raw);
  if (resumes) return clampSeconds(Number(resumes[1]));
  const clock = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(raw);
  if (clock) {
    const target = new Date(
      Number(clock[1]),
      Number(clock[2]) - 1,
      Number(clock[3]),
      Number(clock[4]),
      Number(clock[5]),
      clock[6] === undefined ? 0 : Number(clock[6]),
    ).getTime();
    if (!Number.isFinite(target)) return undefined;
    return clampSeconds((target - nowMs) / 1000);
  }
  return undefined;
}

function clampSeconds(value: number): number | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  // 上限一年：比这更远的时间多半是解析错了，不如不写。
  return value > 366 * 24 * 3600 ? undefined : value;
}

/** 「约 10 小时后恢复」 / 「约 25 分钟后恢复」 / 「约 40 秒后恢复」。 */
export function recoveryLabel(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 90) return '约 ' + Math.max(1, Math.round(seconds)) + ' 秒后恢复';
  if (seconds < 90 * 60) return '约 ' + Math.round(seconds / 60) + ' 分钟后恢复';
  const hours = seconds / 3600;
  return '约 ' + (hours >= 10 ? Math.round(hours) : hours.toFixed(1)) + ' 小时后恢复';
}

/**
 * 报错 → 一句原因（纯本地关键词归类，不花 token、不联网）。
 *
 * 顺序有意义：先认 429/限流（最常见的那个），再认鉴权、余额、模型不存在、超时、
 * 网络、服务端，最后才是上下文 / 内容策略；一个都认不出就写「未识别的错误」，
 * 把 `code` 原样留给调用方显示。
 */
export function failureReason(failure: unknown, nowMs: number): FailureReason {
  const record = asRecord(failure);
  const code = asString(record?.code).trim().toUpperCase();
  const message = asString(record?.message);
  const text = (code + ' ' + message).toLowerCase();
  const has = (...needles: string[]) => needles.some((needle) => text.includes(needle));

  if (code === 'RATE_LIMIT' || has('429', 'rate limit', 'rate_limit', 'cooling', 'resumes in', '频率限制', '限流')) {
    return { label: '限流', recovery: recoveryLabel(recoverySeconds(message, nowMs)) || undefined };
  }
  if (has('insufficient', 'quota', '余额', '欠费', 'billing', '402')) {
    return { label: '余额不足' };
  }
  if (has('401', 'invalid api key', 'invalid_api_key', 'unauthorized', 'api key', '鉴权', '未授权', 'auth')) {
    return { label: 'Key 无效或没有权限' };
  }
  if (has('403', 'forbidden', '没有权限')) {
    return { label: '没有权限' };
  }
  if (has('404', 'model not found', 'model_not_found', 'no such model', '模型不存在', '模型不可用')) {
    return { label: '模型不存在' };
  }
  if (code === 'TIMEOUT' || has('timeout', 'timed out', '超时')) {
    return { label: '请求超时' };
  }
  if (code === 'TRANSPORT' || has('econn', 'socket', 'network', 'fetch failed', 'enotfound', 'certificate', '证书', '网络')) {
    return { label: '网络不通' };
  }
  if (code === 'SERVER' || has('500', '502', '503', '504', 'overloaded', 'internal server error', '服务端')) {
    return { label: '服务端故障' };
  }
  if (code === 'EMPTY_RESPONSE' || has('empty response', '返回空')) {
    return { label: '返回了空内容' };
  }
  if (has('context length', 'context_length', 'too many tokens', 'maximum context', '上下文')) {
    return { label: '上下文超长' };
  }
  if (has('content filter', 'content_filter', 'safety', 'policy', '内容政策', '安全策略')) {
    return { label: '被内容策略拦下' };
  }
  return { label: '未识别的错误' };
}

/** 原因 + 恢复时间合成一行：`限流，约 10 小时后恢复`。 */
export function reasonText(cause: FailureReason): string {
  return cause.recovery === undefined ? cause.label : cause.label + '，' + cause.recovery;
}

/**
 * `llm/retry` → 「模型报错，正在重试（2/5）」。
 *
 * 同一个 `retryId` 的所有尝试共用一行（调用方按 id 覆盖），所以 5 次重试不会刷出
 * 五行；重试成功后这一行留着当记录，不会自己消失。
 */
export function retryNotice(data: unknown, time: number): NoticeDraft | null {
  const record = asRecord(data);
  if (!record) return null;
  const { detail, code } = failureParts(record.failure);
  const retryId = asString(record.retryId);
  if (retryId.length === 0 && detail.length === 0) return null;
  const retry = asNumber(record.retry);
  const max = asNumber(record.maxRetries);
  const attempt = retry === undefined ? '' : '（' + retry + (max !== undefined && max > 0 ? '/' + max : '') + '）';
  // 重试行和最终失败写同一句原因（用户 2026-12-10：两处说法不一样反而看不懂）。
  const reason = detail.length > 0 || code.length > 0 ? reasonText(failureReason(record.failure, time)) : undefined;
  return {
    id: 'retry-' + (retryId.length > 0 ? retryId : String(time)),
    tone: 'warn',
    title: '模型报错，正在重试' + attempt,
    ...(reason === undefined ? {} : { reason }),
    ...(detail.length > 0 ? { detail } : {}),
    ...(code.length > 0 ? { code } : {}),
    time,
  };
}

/**
 * `turn/end` → 这一轮是怎么结束的。
 *
 * `completed` / `forked` 什么都不显示（正常结束、或者分叉了，不需要提示）；
 * `aborted` 也不显示 —— 那是用户自己按的停止，输入框上已经有过反馈。
 */
export function turnEndNotice(data: unknown, time: number, id: string): NoticeDraft | null {
  const reason = asRecord(asRecord(data)?.reason);
  if (!reason) return null;
  const kind = asString(reason.kind);
  if (kind === 'error') {
    const { detail, code } = failureParts(reason.error);
    const cause = failureReason(reason.error, time);
    return {
      id,
      tone: 'error',
      title: '这一轮失败',
      reason: reasonText(cause),
      ...(detail.length > 0 ? { detail } : {}),
      ...(code.length > 0 ? { code } : {}),
      time,
    };
  }
  if (kind === 'blocked') {
    return { id, tone: 'warn', title: '这一轮被拦下', time };
  }
  if (kind === 'interrupted') {
    return { id, tone: 'info', title: '这一轮被中断', time };
  }
  return null;
}
