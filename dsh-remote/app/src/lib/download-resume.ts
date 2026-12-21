/**
 * How one HTTP answer continues a partially downloaded file.
 *
 * A relayed Tailscale link drops long transfers often; the app keeps the bytes
 * it already has and asks for the rest with `Range: bytes=N-`. Pure so the
 * decision can be tested without a network: `downloads.ts` only applies it.
 */

export interface ResumePlan {
  /** Drop the bytes on disk and start from zero (the host ignored the range). */
  truncate: boolean;
  /** Byte offset the incoming body starts at. */
  start: number;
  /** Full file size when the answer tells us, so progress can be a fraction. */
  total?: number;
  /** Nothing left to fetch: the partial file already holds the whole body. */
  complete: boolean;
  /** The partial bytes cannot be trusted; delete them and start over. */
  restart?: boolean;
}

/** Parse a Content-Range like `bytes 100-999/1000` or `bytes *<total>` without guessing. */
function contentRange(value: string | null | undefined): { start?: number; total?: number } | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/i.exec(value.trim());
  if (match === null) return undefined;
  const start = match[1] === undefined ? undefined : Number(match[1]);
  const total = match[3] === '*' ? undefined : Number(match[3]);
  return {
    ...(start === undefined || !Number.isFinite(start) ? {} : { start }),
    ...(total === undefined || !Number.isFinite(total) || total <= 0 ? {} : { total }),
  };
}

function positive(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function resumePlan(input: {
  /** Bytes already on disk for this URL. */
  have: number;
  /** HTTP status of the answer. */
  status: number;
  contentRange?: string | null;
  contentLength?: string | null;
}): ResumePlan {
  const have = positive(input.have);

  // The host says the range starts past the end: the file is complete only
  // when the answer's total matches the bytes already on disk.
  if (input.status === 416) {
    const parsed = contentRange(input.contentRange);
    const total = parsed?.total;
    if (have > 0 && total !== undefined && have === total) {
      return { truncate: false, start: have, total, complete: true };
    }
    // A 416 without a matching total cannot prove the partial is complete.
    // Keeping it could mark a truncated file as saved; restart instead.
    return {
      truncate: false,
      start: have,
      ...(total === undefined ? {} : { total }),
      complete: false,
      restart: true,
    };
  }

  if (input.status === 206) {
    const parsed = contentRange(input.contentRange);
    const total = parsed?.total;
    // A 206 whose range starts somewhere else would append bytes at the wrong
    // offset. Never produce a silently corrupt file; drop it and retry.
    if ((parsed?.start !== undefined && parsed.start !== have)
      || (total !== undefined && have > total)) {
      return {
        truncate: false,
        start: have,
        ...(total === undefined ? {} : { total }),
        complete: false,
        restart: true,
      };
    }
    return { truncate: false, start: have, ...(total === undefined ? {} : { total }), complete: false };
  }

  // 200: either no range was asked (fresh download) or the host ignored it, in
  // which case the body is the whole file and the partial must be dropped.
  const length = positive(Number(input.contentLength));
  if (input.status !== 200) {
    return { truncate: false, start: have, ...(length > 0 ? { total: length } : {}), complete: false, restart: true };
  }
  return {
    truncate: have > 0,
    start: 0,
    ...(length > 0 ? { total: length } : {}),
    complete: false,
  };
}

/** How the bytes on disk compare with a known file size. */
export type SizeVerdict = 'unknown' | 'ok' | 'short' | 'long';

export function sizeVerdict(actual: number, expected: number | undefined): SizeVerdict {
  if (expected === undefined || !Number.isFinite(expected) || expected <= 0) return 'unknown';
  if (!Number.isFinite(actual) || actual < 0) return 'unknown';
  if (actual < expected) return 'short';
  if (actual > expected) return 'long';
  return 'ok';
}

/* -------------------------------------------- 切后台被打断：要不要自己续上 */

/** 一次保存最多自动续几次（避免在没网时无限重试）。 */
export const AUTO_RESUME_LIMIT = 2;

export interface AutoResumeInput {
  /** 失败原因（DownloadError.code）；undefined = 不是 DownloadError。 */
  code?: string;
  /** 这次保存期间 App 有没有切到过后台。 */
  wentBackground: boolean;
  /** 已经自动续过几次。 */
  attempts: number;
  /** 用户自己点了「取消」。 */
  cancelledByUser?: boolean;
}

/**
 * 切后台导致的「保存中断」要不要回前台自动接着下。
 *
 * 为什么需要：Android（尤其 MIUI 一类 ROM）会在 App 切后台时冻结/降速进程或
 * socket，正在传的文件就被掐断，界面直接报「保存失败」。文件的部分字节是留在
 * cache 里的，`resumePlan()` 也支持 `Range` 续传 —— 所以这里判断「该不该悄悄再
 * 起一次」，把用户手动再点一次的动作省掉。
 *
 * 规则：
 * - 用户自己取消的、或者根本没切过后台的，不自动续；
 * - 只对网络类失败自动续（写盘失败续了也没用）；
 * - 最多 {@link AUTO_RESUME_LIMIT} 次，仍然失败就照常报错。
 */
export function shouldAutoResume(input: AutoResumeInput): boolean {
  if (input.cancelledByUser === true) return false;
  if (!input.wentBackground) return false;
  if (!(input.attempts < AUTO_RESUME_LIMIT)) return false;
  const code = input.code;
  if (code === undefined || code === 'network') return true;
  return false;
}
