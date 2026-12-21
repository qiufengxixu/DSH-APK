/**
 * file-size.ts - 保存前先知道文件多大。
 *
 * The phone saves files from the host's workspace endpoint and from plain https
 * links. The host endpoint understands `Range`, so a one-byte request answers
 * `content-range: bytes 0-0/<total>` and the size arrives without transferring
 * the file. A third-party link is asked with `HEAD`, because we cannot know how
 * it treats `Range`, and a plain GET would download the whole thing just to read
 * a header.
 *
 * Nothing here needs the file to be readable: an unknown size is `undefined`, and
 * the UI simply shows nothing (never «0 KB», which would be a lie).
 */

import { getKnownHostOrigins, getSecureChannel, isHostV1Url, splitHostUrl } from './secure-session.ts';

/** How to ask: the host's own endpoint, or somebody else's server. */
export type FileSizeMode = 'range' | 'head';

/** Answers already on their way, keyed by «how + url» (auth changes the file). */
const cache = new Map<string, Promise<number | undefined>>();

/** Forgets every probed size; used by the tests and when the host changes. */
export function clearFileSizeCache(): void {
  cache.clear();
}

/**
 * The total size carried by a range/HEAD answer.
 *
 * `bytes 0-0/12345` (a 206) and `bytes *\/12345` (a 416) both state the total;
 * a plain 200 only knows its own `content-length`. Anything else — a 206 without
 * a parsable total, a missing or zero length — is unknown, not zero.
 */
export function sizeFromHeaders(input: {
  contentRange?: string | null;
  contentLength?: string | null;
  status?: number;
}): number | undefined {
  const range = /^bytes\s+(?:\d+-\d+|\*)\/(\d+)$/i.exec((input.contentRange ?? '').trim());
  if (range) {
    const total = Number(range[1]);
    return Number.isFinite(total) && total > 0 ? total : undefined;
  }
  if ((input.status ?? 200) !== 200) return undefined;
  const length = Number((input.contentLength ?? '').trim());
  return Number.isFinite(length) && length > 0 ? length : undefined;
}

/**
 * Asks one URL how big the file is.
 *
 * The answer is cached per URL so a card that re-renders (or the same file in two
 * cards) is asked once. A failed probe is **not** cached: the next scroll, or a
 * host that just came back, gets another chance.
 */
export async function probeFileSize(input: {
  url: string;
  headers?: Record<string, string>;
  mode?: FileSizeMode;
  signal?: AbortSignal;
}): Promise<number | undefined> {
  const url = input.url.trim();
  if (!url) return undefined;
  const mode: FileSizeMode = input.mode ?? 'range';
  // The bearer token decides which file a URL answers with, so it is part of the key.
  const key = (input.headers?.Authorization ? 'auth ' : 'anon ') + mode + ' ' + url;
  const hit = cache.get(key);
  if (hit) return hit;
  const task = ask(url, mode, input.headers, input.signal);
  cache.set(key, task);
  const bytes = await task;
  if (bytes === undefined) cache.delete(key);
  return bytes;
}

async function ask(
  url: string,
  mode: FileSizeMode,
  headers: Record<string, string> | undefined,
  signal: AbortSignal | undefined,
): Promise<number | undefined> {
  type ProbeResponse = {
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    arrayBuffer(): Promise<ArrayBuffer>;
  };
  let response: ProbeResponse;
  try {
    const secure = getSecureChannel();
    const origins = secure !== null ? secure.origins : getKnownHostOrigins();
    const hostUrl = isHostV1Url(url, origins);
    if (hostUrl && secure === null) return undefined;
    const parts = hostUrl && secure !== null ? splitHostUrl(url, origins) : null;
    response = parts !== null
      ? await secure!.fetchBlob(parts.path, parts.query, 'bytes=0-0', signal, parts.origin)
      : await fetch(url, {
          method: mode === 'head' ? 'HEAD' : 'GET',
          headers: { ...(headers ?? {}), ...(mode === 'head' ? {} : { Range: 'bytes=0-0' }) },
          signal,
        });
  } catch {
    return undefined;
  }
  try {
    if (!response.ok && response.status !== 206 && response.status !== 416) return undefined;
    const bytes = sizeFromHeaders({
      contentRange: response.headers.get('content-range'),
      contentLength: response.headers.get('content-length') ?? response.headers.get('x-dsh-plain-length'),
      status: response.status,
    });
    // A 206 carries exactly one byte; drain it so the connection is reclaimed.
    // A 200 means the range was ignored — that body is the whole file, so it is
    // left untouched (the size is still readable from the headers).
    if (response.status === 206) {
      try {
        await response.arrayBuffer();
      } catch {
        // The headers were all we needed.
      }
    }
    return bytes;
  } catch {
    return undefined;
  }
}
