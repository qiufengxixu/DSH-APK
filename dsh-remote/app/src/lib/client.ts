/**
 * RemoteClient: HTTP JSON + SSE transport for the DSH Remote protocol v1.
 *
 * Contract: docs/app-architecture.md section 3.1. The store owns this object;
 * screens never talk to it directly. Every request throws ApiError with the
 * protocol error code attached, and every SSE frame is re-emitted as a typed
 * client event.
 */

import { ApiError, isApiError } from './errors';
import { inflateSync } from 'fflate';
import { fetchText } from './http';
import { normalizeBaseUrl } from './pairing';
import { SseConnection } from './sse';
import {
  b64uDecode,
  b64uEncode,
  blobNonce,
  deviceKeyHash,
  hkdf,
  hmacSha512,
  newKeyPair,
  open,
  openWithNonce,
  seal,
  sharedSecret,
  utf8,
  utf8Decode,
  verificationCode,
} from './crypto';
import { setSecureChannel, type SecureBlobResponse, type SecureReader } from './secure-session';
import type { SseMessage } from './sse-parser';
import type {
  WorkspaceChangeSummary,
  WorkspaceDiff,
  Approval,
  ApprovalDecision,
  AssistantPayload,
  CommandDescriptor,
  CommandRunResult,
  CreateSessionOptions,
  Device,
  Health,
  HelloPayload,
  HistoryPage,
  HostInfo,
  HostRebootResult,
  HostRestartResult,
  HostShutdownResult,
  LinkInfo,
  AccountInfo,
  ModelCatalog,
  MessageFeedback,
  ModelSelection,
  OpenSessionOptions,
  PairResult,
  PanelSummary,
  PromptPayload,
  WorkBuddyCheck,
  QueuePayload,
  Question,
  QuestionResolvedPayload,
  QuestionSubmission,
  SessionDetail,
  SessionEvent,
  SessionEventPayload,
  SessionListResponse,
  SessionRow,
  SessionStatePayload,
  SessionStatusPayload,
  SnapshotPayload,
  SubscriptionClosedPayload,
  SseErrorPayload,
} from './types';
import { PROTOCOL_VERSION } from './types';

/** Payloads emitted on the client event bus. */
export interface ClientEvents {
  /** session.event: one new DSH session event. */
  event: SessionEventPayload;
  /** session.assistant: one assistant stream frame. */
  assistant: AssistantPayload;
  /** session.snapshot: full opening snapshot for an open subscription. */
  snapshot: SnapshotPayload;
  /** session.state: running/active changed. */
  state: SessionStatePayload;
  /** session.status: global running/active update. */
  status: SessionStatusPayload;
  /** session.added / session.removed. */
  listChanged: { kind: 'added'; row: SessionRow } | { kind: 'removed'; sessionId: string };
  /** approval.request. */
  approval: Approval;
  /** approval.resolved. */
  approvalResolved: { id: string; outcome: string };
  /** question.request (also accepted as question.created). */
  question: Question;
  /** question.resolved. */
  questionResolved: { id: string; outcome: string };
  /** SSE connection-level error frame. */
  error: SseErrorPayload;
  /** SSE stream became usable (initial connect or a successful reconnect). */
  open: undefined;
  /** SSE stream dropped; willReconnect=false means retries stopped. */
  close: { willReconnect: boolean; error?: string };
  /** SSE hello frame. */
  hello: HelloPayload;
  /** Server rejected the device token (HTTP 401 or SSE error unauthorized). */
  unauthorized: undefined;
  subscriptionClosed: SubscriptionClosedPayload;
}

type Handler<K extends keyof ClientEvents> = (payload: ClientEvents[K]) => void;

export interface RemoteClientOptions {
  baseUrl: string;
  token?: string;
  /** 设备 id（握手时告诉电脑是哪台设备）。 */
  deviceId?: string;
  /** 这台电脑已知的全部地址（baseUrl / alt / 局域网 / 公网）。 */
  origins?: string[];
  /** Injectable fetch (tests / non-RN environments). */
  fetchImpl?: typeof fetch;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Delay before the one automatic retry of an idempotent request. */
  retryDelayMs?: number;
  /** Initial SSE backoff (protocol 6.2: 1s -> 30s). */
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

/** Lazily load expo/fetch: the only fetch in the app that exposes a streaming
 * body (`response.body.getReader()`). Global RN fetch is whatwg-fetch (XHR)
 * and has no `body`, so downloads would otherwise buffer the whole file. */
let expoFetchPromise: Promise<typeof fetch | undefined> | null = null;
function loadStreamingFetch(): Promise<typeof fetch | undefined> {
  if (expoFetchPromise === null) {
    expoFetchPromise = import('expo/fetch')
      .then((module) => (typeof module.fetch === 'function' ? (module.fetch as typeof fetch) : undefined))
      .catch(() => undefined);
  }
  return expoFetchPromise;
}

/**
 * Per-request deadline. A relayed Tailscale link (Tokyo, 200–300 ms RTT) stalls
 * for several seconds now and then; 30 s keeps a busy turn from looking dead.
 */
export const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * History is bulk data (hundreds of KB of JSON per chunk), not a status read:
 * over a relay one chunk can take much longer than 30 s without anything being
 * wrong with the link.
 */
export const HISTORY_TIMEOUT_MS = 60_000;
/** Pairing is a short exchange; do not park the pairing screen for 30 s. */
export const PAIR_TIMEOUT_MS = 20_000;
/**
 * The WorkBuddy check spends ~24 s in the sequential probes (2.5 + 5 + 8 + 8)
 * and then refreshes each account's credits with a bounded pool (up to 10 s
 * per account, three at a time). Keep enough room for both.
 */
export const WORKBUDDY_TIMEOUT_MS = 60_000;
/** Wait before the single silent retry of an idempotent request. */
export const RETRY_DELAY_MS = 800;

/**
 * True when the request never got a verdict from the host: a timeout or a
 * dropped connection. HTTP errors (4xx/5xx) are never retried.
 */
export function isTransientFailure(error: unknown): boolean {
  return isApiError(error) && error.status === 0 && (error.code === 'timeout' || error.code === 'network');
}

/**
 * Requests that can safely run twice: every GET, plus the two session POSTs
 * whose duplicate is harmless (`open` replaces the subscription, `close` is
 * idempotent by protocol). Prompts, approvals, question answers, forks and
 * renames are never retried.
 */
export function isRetriableRequest(method: string, path: string, error: unknown): boolean {
  if (!isTransientFailure(error)) return false;
  const verb = method.toUpperCase();
  if (verb === 'GET') return true;
  if (verb !== 'POST') return false;
  const clean = path.split('?')[0] ?? path;
  return /^\/v1\/sessions\/[^/]+\/(open|close)$/.test(clean);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function joinUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, '') + path;
}

function splitPath(path: string): [string, string] {
  const index = path.indexOf('?');
  return index === -1 ? [path, ''] : [path.slice(0, index), path.slice(index + 1)];
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const chunk of chunks) length += chunk.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Best-effort readable error from a plaintext 401 (before the session exists). */
function plaintextErrorReason(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } };
    return typeof parsed?.error?.message === 'string' ? parsed.error.message : '';
  } catch {
    return '';
  }
}

/**
 * Decode the plaintext of a sealed JSON response / SSE event.
 * Plugins that negotiated `deflate` prefix big payloads: 0x00 = raw UTF-8 JSON,
 * 0x01 = raw deflate (fflate inflateSync). Older plugins send bare JSON.
 */
function decodeSealedText(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return '';
  if (bytes[0] === 1) {
    try {
      return utf8Decode(inflateSync(bytes.subarray(1)));
    } catch {
      return null;
    }
  }
  if (bytes[0] === 0) return utf8Decode(bytes.subarray(1));
  return utf8Decode(bytes);
}

function decryptFrames(key: Uint8Array, prefix: Uint8Array, raw: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let offset = 0;
  let counter = 0;
  while (offset + 4 <= raw.length) {
    const length = ((raw[offset]! << 24) | (raw[offset + 1]! << 16) | (raw[offset + 2]! << 8) | raw[offset + 3]!) >>> 0;
    offset += 4;
    if (offset + length > raw.length) throw new Error('加密分片不完整');
    const opened = openWithNonce(key, blobNonce(prefix, counter), raw.subarray(offset, offset + length));
    if (opened === null) throw new Error('加密分片校验失败');
    parts.push(opened);
    offset += length;
    counter += 1;
  }
  if (offset !== raw.length) throw new Error('加密分片长度不对');
  return concatChunks(parts);
}

function decryptingReader(key: Uint8Array, prefix: Uint8Array, rawReader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?(): Promise<void> }): SecureReader {
  // 帧队列：网络分块和加密帧不对齐，逐块拼接成一个大 buffer 会产生大量拷贝；
  // 这里只记录每个块的偏移，凑够一整帧再取出来解密。
  const chunks: Uint8Array[] = [];
  let headOffset = 0;
  let total = 0;
  let counter = 0;
  let finished = false;
  const push = (chunk: Uint8Array): void => {
    chunks.push(chunk);
    total += chunk.length;
  };
  const ensure = async (need: number): Promise<boolean> => {
    while (total < need && !finished) {
      const chunk = await rawReader.read();
      if (chunk.done) {
        finished = true;
        break;
      }
      if (chunk.value && chunk.value.length > 0) push(chunk.value);
    }
    return total >= need;
  };
  const peekByte = (index: number): number => {
    let remaining = index;
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      const chunk = chunks[chunkIndex]!;
      const start = chunkIndex === 0 ? headOffset : 0;
      const available = chunk.length - start;
      if (remaining < available) return chunk[start + remaining]!;
      remaining -= available;
    }
    return 0;
  };
  const take = (length: number): Uint8Array => {
    const out = new Uint8Array(length);
    let position = 0;
    while (position < length) {
      const head = chunks[0]!;
      const available = head.length - headOffset;
      const use = Math.min(available, length - position);
      out.set(head.subarray(headOffset, headOffset + use), position);
      position += use;
      headOffset += use;
      total -= use;
      if (headOffset >= head.length) {
        chunks.shift();
        headOffset = 0;
      }
    }
    return out;
  };
  return {
    async read() {
      for (;;) {
        if (!(await ensure(4))) {
          if (total === 0) return { done: true };
          throw new Error('加密分片不完整');
        }
        const length = ((peekByte(0) << 24) | (peekByte(1) << 16) | (peekByte(2) << 8) | peekByte(3)) >>> 0;
        if (!(await ensure(4 + length))) throw new Error('加密分片不完整');
        const frame = take(4 + length);
        const opened = openWithNonce(key, blobNonce(prefix, counter), frame.subarray(4));
        if (opened === null) throw new Error('加密分片校验失败');
        counter += 1;
        return { done: false, value: opened };
      }
    },
    async cancel() {
      await rawReader.cancel?.();
    },
  };
}

/** RemoteClient owns one device token and at most one SSE stream. */
export class RemoteClient {
  baseUrl: string;
  token?: string;
  deviceId?: string;

  private readonly fetchImpl: typeof fetch;
  private readonly preferStreamingBlobFetch: boolean;
  private readonly origins: string[];
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly handlers = new Map<string, Set<(payload: never) => void>>();
  private sse: SseConnection | null = null;
  /** 端到端加密会话（握手后才有；每次重连重新握手）。 */
  private secure: { id: string; key: Uint8Array } | null = null;
  private securePromise: Promise<{ id: string; key: Uint8Array }> | null = null;
  private phoneSeq = 0;
  private sseGeneration = 0;

  constructor(options: RemoteClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.token = options.token;
    this.deviceId = options.deviceId;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.preferStreamingBlobFetch = options.fetchImpl === undefined;
    const list = [this.baseUrl, ...(options.origins ?? [])];
    this.origins = list.filter((item, index) => list.findIndex((other) => other.toLowerCase() === item.toLowerCase()) === index);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
    this.minBackoffMs = options.minBackoffMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
  }

  // ---------------------------------------------------------------- events

  /** Subscribe to a client event; returns an unsubscribe function. */
  on<K extends keyof ClientEvents>(event: K, handler: Handler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as (payload: never) => void);
    return () => {
      set?.delete(handler as (payload: never) => void);
    };
  }

  off<K extends keyof ClientEvents>(event: K, handler: Handler<K>): void {
    this.handlers.get(event)?.delete(handler as (payload: never) => void);
  }

  private emit<K extends keyof ClientEvents>(event: K, payload: ClientEvents[K]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        (handler as Handler<K>)(payload);
      } catch {
        // A broken subscriber must not kill the event stream.
      }
    }
  }

  // -------------------------------------------------------------- HTTP JSON

  /**
   * HTTP JSON with one silent retry for an idempotent request that only timed
   * out or lost the connection. A second failure is surfaced unchanged, so the
   * caller (and the banner) only ever sees a genuinely unavailable host.
   */
  private async request<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    try {
      return await this.send<T>(method, path, body, timeoutMs);
    } catch (error) {
      if (!isRetriableRequest(method, path, error)) throw error;
      await delay(this.retryDelayMs);
      return this.send<T>(method, path, body, timeoutMs);
    }
  }

  /**
   * One round trip; `request` wraps it with the idempotent retry.
   *
   * 所有请求都走端到端加密：真实的方法 / 路径 / 参数 / body 放进密文，POST 到
   * 固定的 `/v1/e2e`，响应也是密文。没有明文 token 的降级路径。
   */
  private async send<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    let session = await this.ensureSecure();
    const attempt = async (current: { id: string; key: Uint8Array }): Promise<{ done: true; value: T } | { done: false; reason: string }> => {
      const seq = ++this.phoneSeq;
      const [pathname, query] = splitPath(path);
      const envelope = {
        m: method,
        p: pathname,
        ...(query.length > 0 ? { q: query } : {}),
        ...(body === undefined ? {} : { b: body }),
      };
      const ciphertext = b64uEncode(seal(current.key, 0, seq, utf8(JSON.stringify(envelope))));
      const { response, text } = await fetchText(
        this.fetchImpl,
        joinUrl(this.baseUrl, '/v1/e2e'),
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'text/plain; charset=utf-8',
            'x-dsh-session': current.id,
            'x-dsh-seq': String(seq),
          },
          body: ciphertext,
        },
        timeoutMs ?? this.timeoutMs,
      );
      const payload = this.openResponse(current.key, text);
      if (payload === null) {
        // 电脑端不认这个会话了（重启 / 过期）：重新握手再试一次。
        if (response.status === 401) return { done: false, reason: plaintextErrorReason(text) };
        if (response.status === 404 || response.status === 405 || response.status === 410) {
          throw new ApiError(response.status, 'upgrade-required', '电脑端插件太旧，请更新到 0.3.42 以上（需要端到端加密）');
        }
        throw new ApiError(response.status, 'invalid-argument', '电脑端返回了无法解密的响应');
      }
      if (!response.ok) {
        const error = (payload as { error?: { code?: unknown; message?: unknown; details?: unknown } }).error ?? {};
        throw new ApiError(
          response.status,
          typeof error.code === 'string' ? error.code : 'internal',
          typeof error.message === 'string' ? error.message : 'HTTP ' + response.status,
          error.details,
        );
      }
      return { done: true, value: payload as T };
    };
    let handshookAfterFailure = false;
    for (;;) {
      // Concurrent requests and image/file reads share one session and go over
      // separate HTTP connections, so sequence numbers can arrive out of order.
      // Old plugins reject that as "invalid encrypted request"; retry such a
      // request on the same session with a new sequence number. The envelope was
      // rejected before reaching the route, so a non-idempotent request is safe.
      for (let reorderRetries = 0; reorderRetries <= 2; reorderRetries += 1) {
        const result = await attempt(session);
        if (result.done) return result.value;
        if (/invalid encrypted request/i.test(result.reason)) continue;
        if (handshookAfterFailure && /device revoked|missing or invalid device token|invalid device token/i.test(result.reason)) {
          // The host accepted a fresh handshake, then revoked the device before
          // this request reached it: this one is a real auth failure.
          this.emit('unauthorized', undefined);
          throw new ApiError(401, 'unauthorized', '认证已失效，请重新配对');
        }
        break;
      }
      if (handshookAfterFailure) {
        // We got a fresh session and still could not get the request accepted.
        // That is a transient transport/session race, not a bad pair token.
        throw new ApiError(0, 'encrypted-request-rejected', '加密请求没有被电脑接受，请重试');
      }
      // 只清掉这次失败用到的会话：并发请求可能已经换上了新的会话，别把新的也清了。
      if (this.secure === session) this.clearSecure();
      // 真正的设备失效会在握手时抛错并发出 unauthorized；这里不提前报重新配对。
      session = await this.ensureSecure();
      handshookAfterFailure = true;
    }
  }

  private openResponse(key: Uint8Array, text: string): unknown | null {
    if (!text) return {};
    let parsed: { s?: unknown; d?: unknown };
    try {
      parsed = JSON.parse(text) as { s?: unknown; d?: unknown };
    } catch {
      return null;
    }
    if (typeof parsed?.s !== 'number' || typeof parsed?.d !== 'string') return null;
    const bytes = b64uDecode(parsed.d);
    if (bytes === null) return null;
    const opened = open(key, 1, parsed.s, bytes);
    if (opened === null) return null;
    const plain = decodeSealedText(opened);
    if (plain === null) return null;
    try {
      return JSON.parse(plain) as unknown;
    } catch {
      return null;
    }
  }

  private async ensureSecure(): Promise<{ id: string; key: Uint8Array }> {
    if (this.secure !== null) return this.secure;
    if (this.securePromise !== null) return this.securePromise;
    this.securePromise = this.openSecure().finally(() => {
      this.securePromise = null;
    });
    return this.securePromise;
  }

  private clearSecure(): void {
    this.secure = null;
    setSecureChannel(null);
  }

  /** POST /v1/handshake: X25519 + token 的哈希 → 会话密钥。 */
  private async openSecure(): Promise<{ id: string; key: Uint8Array }> {
    if (!this.token) throw new ApiError(0, 'unauthorized', '缺少设备 token，请重新配对');
    if (!this.deviceId) throw new ApiError(0, 'upgrade-required', '缺少设备 id，请重新配对');
    const ephemeral = newKeyPair();
    const handshake = async (withToken: boolean) => {
      const { response, text } = await fetchText(
        this.fetchImpl,
        joinUrl(this.baseUrl, '/v1/handshake'),
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json; charset=utf-8',
            ...(withToken && this.token ? { Authorization: 'Bearer ' + this.token } : {}),
          },
          body: JSON.stringify({
            deviceId: this.deviceId,
            pubKey: b64uEncode(ephemeral.publicKey),
            caps: ['deflate'],
          }),
        },
        this.timeoutMs,
      );
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
      const error = (parsed?.error ?? {}) as { code?: unknown; message?: unknown };
      return { response, parsed, code: typeof error.code === 'string' ? error.code : undefined, message: error.message };
    };
    let { response, parsed, code, message } = await handshake(false);
    // 从插件 0.3.42 之前升级上来的已配对设备没有加密密钥：电脑端回
    // repair-required。带上旧 token 再握一次手，让电脑端给这台设备补上 keyHash
    // （旧协议本来就是明文 bearer，这一次不会更差），之后不再发送明文 token。
    if (!response.ok && response.status === 401 && code === 'repair-required') {
      ({ response, parsed, code, message } = await handshake(true));
    }
    if (!response.ok) {
      if (response.status === 401) this.emit('unauthorized', undefined);
      if (response.status === 404) {
        throw new ApiError(404, 'upgrade-required', '电脑端插件太旧，请更新到 0.3.42 以上（需要端到端加密）');
      }
      throw new ApiError(
        response.status,
        code ?? (response.status === 401 ? 'unauthorized' : 'internal'),
        typeof message === 'string' ? message : (code === 'repair-required' ? '电脑端已升级加密，请重新配对一次' : response.status === 401 ? '认证已失效，请重新配对' : 'HTTP ' + response.status),
      );
    }
    const sessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId : '';
    const hostKey = typeof parsed?.pubKey === 'string' ? b64uDecode(parsed.pubKey) : null;
    if (sessionId.length === 0 || hostKey === null || hostKey.length !== 32) {
      throw new ApiError(0, 'invalid-argument', '电脑端握手响应无效');
    }
    const key = hkdf(
      sharedSecret(hostKey, ephemeral.secretKey),
      deviceKeyHash(this.token),
      'dshremote-e2e-v1|' + this.deviceId,
      32,
    );
    const proof = b64uEncode(hmacSha512(key, utf8('host|' + sessionId)).slice(0, 32));
    if (typeof parsed?.proof !== 'string' || parsed.proof !== proof) {
      throw new ApiError(0, 'unauthorized', '电脑端握手校验失败');
    }
    this.secure = { id: sessionId, key };
    setSecureChannel({
      baseUrl: this.baseUrl,
      origins: this.origins,
      fetchBlob: (path, query, range, signal, origin) => this.fetchBlob(sessionId, key, path, query, range, signal, origin),
    });
    return this.secure;
  }

  /** Encrypted binary download: `/v1/e2e/blob` with framed AEAD chunks. */
  private async fetchBlob(
    sessionId: string,
    key: Uint8Array,
    path: string,
    query: string,
    range: string | undefined,
    signal?: AbortSignal,
    origin?: string,
  ): Promise<SecureBlobResponse> {
    const seq = ++this.phoneSeq;
    const envelope = { p: path, ...(query.length > 0 ? { q: query } : {}), ...(range === undefined ? {} : { r: range }) };
    const ciphertext = b64uEncode(seal(key, 0, seq, utf8(JSON.stringify(envelope))));
    const blobFetch = this.preferStreamingBlobFetch ? (await loadStreamingFetch()) ?? this.fetchImpl : this.fetchImpl;
    const response = await blobFetch(joinUrl(origin ?? this.baseUrl, '/v1/e2e/blob'), {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'x-dsh-session': sessionId,
        'x-dsh-seq': String(seq),
      },
      body: ciphertext,
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        headers: response.headers,
        body: null,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }
    const prefix = b64uDecode(response.headers.get('x-dsh-blob') ?? '');
    if (prefix === null || prefix.length !== 16) {
      throw new ApiError(0, 'invalid-argument', '电脑端下载响应缺少加密头');
    }
    const blobKey = hkdf(key, prefix, 'dshremote-blob-v1', 32);
    const rawReader = response.body?.getReader();
    if (rawReader === undefined) {
      const plain = decryptFrames(blobKey, prefix, new Uint8Array(await response.arrayBuffer()));
      let consumed = false;
      return {
        ok: true,
        status: response.status,
        headers: response.headers,
        body: {
          getReader: () => ({
            read: async () => {
              if (consumed) return { done: true };
              consumed = true;
              return { done: false, value: plain };
            },
          }),
        },
        arrayBuffer: async () => plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) as ArrayBuffer,
      };
    }
    const reader = decryptingReader(blobKey, prefix, rawReader);
    return {
      ok: true,
      status: response.status,
      headers: response.headers,
      body: { getReader: () => reader },
      arrayBuffer: async () => {
        const chunks: Uint8Array[] = [];
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          if (next.value) chunks.push(next.value);
        }
        const all = concatChunks(chunks);
        return all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength) as ArrayBuffer;
      },
    };
  }

  // -------------------------------------------------------------- pairing

  /**
   * 配对（插件 0.3.42+）：start → verify（加密配对码）→ 等电脑点「允许」→ status（加密 token）。
   *
   * 配对码、token 都不以明文出现在网络上；`onProgress` 让配对页显示要和电脑
   * 上核对的 6 位数字。
   */
  static async pair(
    baseUrl: string,
    code: string,
    deviceName: string,
    options: {
      deviceId?: string;
      platform?: string;
      appVersion?: string;
      fetchImpl?: typeof fetch;
      timeoutMs?: number;
      /** 二维码里钉住的电脑公钥（有就校验，防止有人冒充电脑）。 */
      hostKey?: string;
      signal?: AbortSignal;
      onProgress?: (progress: { phase: 'waiting-code' | 'waiting-approval'; verificationCode: string; requestId: string }) => void;
    } = {},
  ): Promise<PairResult> {
    const normalized = normalizeBaseUrl(baseUrl);
    const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    const timeoutMs = options.timeoutMs ?? PAIR_TIMEOUT_MS;
    const post = async (path: string, body: unknown): Promise<{ status: number; payload: Record<string, unknown> | null }> => {
      const { response, text } = await fetchText(fetchImpl, joinUrl(normalized, path), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
        body: JSON.stringify(body),
      }, timeoutMs);
      let payload: Record<string, unknown> | null = null;
      try {
        payload = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        payload = null;
      }
      return { status: response.status, payload };
    };
    const errorOf = (status: number, payload: Record<string, unknown> | null, fallback: string): ApiError => {
      const errorBody = payload && typeof payload.error === 'object' && payload.error !== null
        ? (payload.error as Record<string, unknown>)
        : null;
      return new ApiError(
        status,
        errorBody && typeof errorBody.code === 'string' ? errorBody.code : 'internal',
        errorBody && typeof errorBody.message === 'string' ? errorBody.message : fallback,
      );
    };
    if (options.signal?.aborted) throw new ApiError(0, 'cancelled', '已取消配对');
    const ephemeral = newKeyPair();
    const started = await post('/v1/pair/start', {
      pubKey: b64uEncode(ephemeral.publicKey),
      deviceName,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.appVersion ? { appVersion: options.appVersion } : {}),
      ...(options.deviceId ? { deviceId: options.deviceId } : {}),
    });
    if (started.status !== 200 || started.payload === null) {
      if (started.status === 404) {
        throw new ApiError(404, 'upgrade-required', '电脑端插件太旧，请更新到 0.3.42 以上后再配对');
      }
      throw errorOf(started.status, started.payload, 'HTTP ' + started.status);
    }
    const requestId = typeof started.payload.requestId === 'string' ? started.payload.requestId : '';
    const hostKeyText = typeof started.payload.hostKey === 'string' ? started.payload.hostKey : (options.hostKey ?? '');
    const hostPublicKey = hostKeyText.length > 0 ? b64uDecode(hostKeyText) : null;
    if (requestId.length === 0 || hostPublicKey === null || hostPublicKey.length !== 32) {
      throw new ApiError(0, 'invalid-argument', '电脑端配对响应无效');
    }
    if (options.hostKey !== undefined && hostKeyText !== options.hostKey) {
      throw new ApiError(0, 'unauthorized', '电脑端身份和二维码不一致，已停止配对');
    }
    const pairingKey = hkdf(
      sharedSecret(hostPublicKey, ephemeral.secretKey),
      utf8('dshremote-pair-v1'),
      'pair|' + requestId,
      32,
    );
    const code6 = verificationCode(ephemeral.publicKey, hostPublicKey, requestId);
    let phoneSeq = 0;
    let hostSeq = 0;
    const sealToHost = (payload: unknown) => b64uEncode(seal(pairingKey, 0, ++phoneSeq, utf8(JSON.stringify(payload))));
    const openFromHost = (data: unknown): Record<string, unknown> | null => {
      if (typeof data !== 'string') return null;
      const bytes = b64uDecode(data);
      if (bytes === null) return null;
      const opened = open(pairingKey, 1, ++hostSeq, bytes);
      if (opened === null) return null;
      try {
        return JSON.parse(utf8Decode(opened)) as Record<string, unknown>;
      } catch {
        return null;
      }
    };
    options.onProgress?.({ phase: 'waiting-code', verificationCode: code6, requestId });
    if (options.signal?.aborted) throw new ApiError(0, 'cancelled', '已取消配对');
    const verified = await post('/v1/pair/verify', { requestId, data: sealToHost({ code: code.trim() }) });
    if (verified.status !== 200) throw errorOf(verified.status, verified.payload, 'HTTP ' + verified.status);
    if (openFromHost(verified.payload?.data) === null) {
      throw new ApiError(0, 'invalid-argument', '电脑端配对响应无法解密');
    }
    options.onProgress?.({ phase: 'waiting-approval', verificationCode: code6, requestId });
    for (;;) {
      if (options.signal?.aborted) throw new ApiError(0, 'cancelled', '已取消配对');
      await delay(1200);
      if (options.signal?.aborted) throw new ApiError(0, 'cancelled', '已取消配对');
      const polled = await post('/v1/pair/status', { requestId, data: sealToHost({}) });
      if (polled.status !== 200) throw errorOf(polled.status, polled.payload, 'HTTP ' + polled.status);
      const status = openFromHost(polled.payload?.data);
      if (status === null) throw new ApiError(0, 'invalid-argument', '电脑端配对响应无法解密');
      if (status.state === 'approved' && typeof status.token === 'string' && typeof status.deviceId === 'string') {
        const protocol = typeof status.protocol === 'number' ? status.protocol : PROTOCOL_VERSION;
        if (protocol !== PROTOCOL_VERSION) {
          throw new ApiError(0, 'protocol-unsupported', 'Host 协议版本不兼容（' + protocol + '）');
        }
        return { protocol, token: status.token, deviceId: status.deviceId } as PairResult;
      }
      if (status.state === 'denied') throw new ApiError(403, 'pairing-denied', '电脑端拒绝了这次配对');
      if (status.state === 'expired' || status.state === 'unknown') {
        throw new ApiError(410, 'pairing-expired', '配对请求已过期，请重新扫码');
      }
    }
  }

  // -------------------------------------------------------------- endpoints

  /**
   * GET /v1/health（公开接口：探活时还没有会话 / 没有 token，不走加密通道）。
   * 只含电脑名、协议版本、hostKey 这类公开信息。
   */
  async health(): Promise<Health> {
    const read = async (): Promise<Health> => {
      const { response, text } = await fetchText(
        this.fetchImpl,
        joinUrl(this.baseUrl, '/v1/health'),
        { method: 'GET', headers: { Accept: 'application/json' } },
        this.timeoutMs,
      );
      let parsed: Health | null = null;
      try {
        parsed = text ? (JSON.parse(text) as Health) : null;
      } catch {
        parsed = null;
      }
      if (!response.ok) {
        throw new ApiError(response.status, response.status === 401 ? 'unauthorized' : 'internal', 'HTTP ' + response.status);
      }
      if (parsed === null) throw new ApiError(response.status, 'invalid-argument', 'Host 返回了无法解析的 JSON');
      return parsed;
    };
    try {
      return await read();
    } catch (error) {
      if (!isRetriableRequest('GET', '/v1/health', error)) throw error;
      await delay(this.retryDelayMs);
      return read();
    }
  }

  /**
   * GET /v1/link (plugin 0.3.14+): did this request arrive over the LAN, a
   * direct Tailscale path, or a DERP relay? Old hosts answer 404.
   */
  link(): Promise<LinkInfo> {
    return this.request<LinkInfo>('GET', '/v1/link');
  }

  /** GET /v1/account (plugin 0.3.16+): the DeepSeek account signed in on the host. */
  account(): Promise<AccountInfo> {
    return this.request<AccountInfo>('GET', '/v1/account');
  }

  /**
   * Absolute URL of the host-local web panel (the WorkBuddy dashboard), proxied
   * by the plugin. The device token rides in the path because the proxied page
   * makes its own requests and cannot add an Authorization header.
   */
  panelUrl(path?: string): string | undefined {
    if (!this.token) return undefined;
    const suffix = path === undefined || path.length === 0 ? '/' : path.startsWith('/') ? path : '/' + path;
    return joinUrl(this.baseUrl, '/v1/panel/' + this.token + suffix);
  }

  /**
   * Read the panel's two public status endpoints through the same proxy. They
   * need no panel password, so the settings card can show live numbers without
   * the app ever holding the wb-proxy password. Failures are normal (wb-proxy
   * not running) and never throw.
   */
  async panelSummary(): Promise<PanelSummary> {
    if (!this.token) return { reachable: false };
    let health: Record<string, unknown> | null = null;
    let status: Record<string, unknown> | null = null;
    try {
      const summary = await this.request<{ health?: Record<string, unknown> | null; status?: Record<string, unknown> | null }>(
        'GET',
        '/v1/panel-summary',
      );
      health = summary?.health ?? null;
      status = summary?.status ?? null;
    } catch {
      return { reachable: false };
    }
    if (health === null && status === null) return { reachable: false };
    const number = (source: Record<string, unknown> | null, key: string) => {
      const value = source?.[key];
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    };
    const flag = (source: Record<string, unknown> | null, key: string) => {
      const value = source?.[key];
      return typeof value === 'boolean' ? value : undefined;
    };
    const text = (source: Record<string, unknown> | null, key: string) => {
      const value = source?.[key];
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    };
    const expiresAt = number(health, 'expires_at');
    return {
      reachable: true,
      accounts: number(health, 'accounts'),
      accountsReady: number(health, 'accounts_ready'),
      realm: text(health, 'realm'),
      // wb-proxy reports epoch seconds.
      expiresAt: expiresAt === undefined ? undefined : expiresAt * 1000,
      passwordRequired: flag(status, 'panel_password_required'),
      passwordIsDefault: flag(status, 'panel_password_is_default'),
      apiKeySet: flag(status, 'api_key_set'),
    };
  }

  /**
   * POST /v1/workbuddy/check. `password` is sent with this request only; the
   * client never stores it. An empty password runs the public checks and marks
   * the login/accounts/availability rows as skipped.
   */
  workbuddyCheck(password?: string): Promise<WorkBuddyCheck> {
    const body = password !== undefined && password.length > 0 ? { password } : {};
    return this.request<WorkBuddyCheck>('POST', '/v1/workbuddy/check', body, WORKBUDDY_TIMEOUT_MS);
  }

  /** GET /v1/host. */
  host(): Promise<HostInfo> {
    return this.request<HostInfo>('GET', '/v1/host');
  }

  /**
   * POST /v1/host/restart. The host answers first and restarts itself a
   * moment later; the connection drops and comes back through the normal
   * reconnect path.
   */
  restartHost(): Promise<HostRestartResult> {
    return this.request<HostRestartResult>('POST', '/v1/host/restart', {}, 15_000);
  }

  /**
   * POST /v1/host/shutdown. The host answers first and the computer shuts down
   * a moment later; the connection then drops.
   */
  shutdownHost(): Promise<HostShutdownResult> {
    return this.request<HostShutdownResult>('POST', '/v1/host/shutdown', { confirm: true }, 15_000);
  }

  /** POST /v1/host/reboot. The host answers first and the computer restarts. */
  rebootHost(): Promise<HostRebootResult> {
    return this.request<HostRebootResult>('POST', '/v1/host/reboot', { confirm: true }, 15_000);
  }

  /** GET /v1/sessions. */
  listSessions(options: { limit?: number; cursor?: string } = {}): Promise<SessionListResponse> {
    const query: string[] = [];
    if (options.limit !== undefined) query.push('limit=' + encodeURIComponent(String(options.limit)));
    if (options.cursor) query.push('cursor=' + encodeURIComponent(options.cursor));
    return this.request<SessionListResponse>('GET', '/v1/sessions' + (query.length ? '?' + query.join('&') : ''));
  }

  /** POST /v1/sessions. */
  createSession(options: CreateSessionOptions = {}): Promise<{ sessionId: string; agentPreset?: string }> {
    return this.request('POST', '/v1/sessions', options);
  }

  forkSession(id: string, options: { atSeq: number; requestId: string }): Promise<{ sessionId: string }> {
    return this.request('POST', '/v1/sessions/' + encodeURIComponent(id) + '/fork', options);
  }
  messageFeedback(id: string, body?: { messageId: string; rating: 'positive' | 'negative' | null; ifVersion: string | null }): Promise<{ items?: MessageFeedback[] } & Partial<MessageFeedback>> {
    return this.request(body ? 'POST' : 'GET', '/v1/sessions/' + encodeURIComponent(id) + '/feedback', body);
  }

  /** GET /v1/sessions/:id. */
  getSession(id: string): Promise<SessionDetail> {
    return this.request<SessionDetail>('GET', '/v1/sessions/' + encodeURIComponent(id));
  }

  /** GET /v1/sessions/:id/history. */
  history(id: string, options: { beforeSeq?: number; maxMessages?: number } = {}): Promise<HistoryPage> {
    const query: string[] = [];
    if (options.beforeSeq !== undefined) query.push('beforeSeq=' + encodeURIComponent(String(options.beforeSeq)));
    if (options.maxMessages !== undefined) query.push('maxMessages=' + encodeURIComponent(String(options.maxMessages)));
    return this.request<HistoryPage>(
      'GET',
      '/v1/sessions/' + encodeURIComponent(id) + '/history' + (query.length ? '?' + query.join('&') : ''),
      undefined,
      HISTORY_TIMEOUT_MS,
    );
  }

  changes(id: string, seq: number): Promise<WorkspaceChangeSummary> {
    return this.request('GET', '/v1/sessions/' + encodeURIComponent(id) + '/changes/' + seq);
  }
  diff(id: string, seq: number, index: number): Promise<WorkspaceDiff> {
    return this.request('GET', '/v1/sessions/' + encodeURIComponent(id) + '/changes/' + seq + '/' + index);
  }
  readFile(id: string, path: string): Promise<{ text: string; eof?: boolean; path?: string }> {
    return this.request('GET', '/v1/sessions/' + encodeURIComponent(id) + '/file?format=text&path=' + encodeURIComponent(path));
  }

  /** POST /v1/sessions/:id/open — subscribes the SSE stream to this session. */
  openSession(
    id: string,
    options: OpenSessionOptions = {},
  ): Promise<{ subscriptionId: string; sessionId?: string }> {
    const body = {
      maxMessages: options.maxMessages ?? 60,
      turnWindow: options.turnWindow ?? { minMessages: 40, minTurns: 1 },
      assistantStream: options.assistantStream ?? true,
    };
    return this.request('POST', '/v1/sessions/' + encodeURIComponent(id) + '/open', body);
  }

  /** POST /v1/sessions/:id/close (idempotent). */
  async closeSession(id: string): Promise<void> {
    await this.request<{ closed?: boolean }>('POST', '/v1/sessions/' + encodeURIComponent(id) + '/close', {});
  }

  /** POST /v1/sessions/:id/prompt. */
  prompt(id: string, payload: PromptPayload): Promise<{ accepted: boolean; requestId?: string }> {
    return this.request('POST', '/v1/sessions/' + encodeURIComponent(id) + '/prompt', payload);
  }

  /** POST /v1/sessions/:id/cancel. */
  cancel(id: string): Promise<{ accepted: boolean }> {
    return this.request('POST', '/v1/sessions/' + encodeURIComponent(id) + '/cancel', {});
  }

  /** GET /v1/sessions/:id/commands — the host's slash-command catalog. */
  commands(id: string): Promise<{ items: CommandDescriptor[] }> {
    return this.request<{ items: CommandDescriptor[] }>('GET', '/v1/sessions/' + encodeURIComponent(id) + '/commands');
  }

  /**
   * POST /v1/sessions/:id/command — run one `/…` line. DSH logs the run and its
   * outcome as `command/run` / `command/done` events, so nothing is shown from
   * this reply; `matched: false` means DSH refused the line outright.
   */
  runCommand(id: string, line: string): Promise<CommandRunResult> {
    return this.request<CommandRunResult>('POST', '/v1/sessions/' + encodeURIComponent(id) + '/command', { line });
  }

  /** POST /v1/sessions/:id/rename. */
  rename(id: string, title: string): Promise<{ title: string; seq?: number }> {
    return this.request('POST', '/v1/sessions/' + encodeURIComponent(id) + '/rename', { title });
  }

  /**
   * POST /v1/sessions/:id/archive (plugin 0.3.11+).
   *
   * Archiving is DSH's own "hide this conversation": the row leaves both the
   * phone and the desktop list, while the session files stay on disk. It is the
   * only way to clear a draft the phone created by accident.
   */
  archive(id: string): Promise<{ archived: boolean }> {
    return this.request('POST', '/v1/sessions/' + encodeURIComponent(id) + '/archive', {});
  }

  /** POST /v1/sessions/:id/model. */
  selectModel(id: string, selection: ModelSelection): Promise<{ selected: ModelSelection }> {
    return this.request('POST', '/v1/sessions/' + encodeURIComponent(id) + '/model', selection);
  }

  /** GET /v1/sessions/:id/team — Agent Teams 开关状态（插件 0.3.30+）。 */
  teamMode(id: string): Promise<{ available: boolean; enabled: boolean }> {
    return this.request<{ available: boolean; enabled: boolean }>('GET', '/v1/sessions/' + encodeURIComponent(id) + '/team');
  }

  /** POST /v1/sessions/:id/team — 切换 Agent Teams。 */
  setTeamMode(id: string, enabled: boolean): Promise<{ enabled: boolean }> {
    return this.request('POST', '/v1/sessions/' + encodeURIComponent(id) + '/team', { enabled });
  }

  /** GET /v1/sessions/:id/queue — messages waiting for this session. */
  getQueue(id: string): Promise<QueuePayload> {
    return this.request<QueuePayload>('GET', '/v1/sessions/' + encodeURIComponent(id) + '/queue');
  }

  /**
   * POST /v1/sessions/:id/queue — `steer` injects the message into the running
   * turn, `remove` drops it. Never retried: the POST is not in the retry list.
   */
  updateQueue(
    id: string,
    itemId: string,
    action: 'steer' | 'remove' | 'edit',
    text?: string,
  ): Promise<QueuePayload> {
    return this.request<QueuePayload>('POST', '/v1/sessions/' + encodeURIComponent(id) + '/queue', {
      itemId,
      action,
      ...(action === 'edit' ? { text: text ?? '' } : {}),
    });
  }

  /** GET /v1/models. */
  models(): Promise<ModelCatalog> {
    return this.request<ModelCatalog>('GET', '/v1/models');
  }

  /** GET /v1/approvals. */
  approvals(): Promise<{ items: Approval[] }> {
    return this.request<{ items: Approval[] }>('GET', '/v1/approvals');
  }

  /** POST /v1/approvals/:id. */
  answerApproval(id: string, decision: ApprovalDecision): Promise<{ resolved: boolean; outcome?: string }> {
    return this.request('POST', '/v1/approvals/' + encodeURIComponent(id), { decision });
  }

  /** GET /v1/questions — pending ask_user_question batches. */
  questions(): Promise<{ items: Question[] }> {
    return this.request<{ items: Question[] }>('GET', '/v1/questions');
  }

  /**
   * POST /v1/presence — is this app on screen right now?
   *
   * The host only takes a prompt away from the desktop while the app is in the
   * foreground: the desktop client cannot close a card it did not answer, so a
   * card opened next to a phone answer would stay behind.
   */
  presence(foreground: boolean): Promise<{ ok: boolean; foreground: boolean }> {
    return this.request<{ ok: boolean; foreground: boolean }>('POST', '/v1/presence', { foreground });
  }

  /** POST /v1/questions/:id — answer the batch, or decline it. */
  answerQuestion(id: string, submission: QuestionSubmission): Promise<{ resolved: boolean; outcome?: string }> {
    return this.request('POST', '/v1/questions/' + encodeURIComponent(id), submission);
  }

  /** GET /v1/devices. */
  devices(): Promise<{ items: Device[] }> {
    return this.request<{ items: Device[] }>('GET', '/v1/devices');
  }

  /** DELETE /v1/devices/:deviceId. */
  deleteDevice(deviceId: string): Promise<{ removed: boolean }> {
    return this.request('DELETE', '/v1/devices/' + encodeURIComponent(deviceId));
  }

  // ------------------------------------------------------------------ SSE

  /** Open (or re-open) the event stream. Requires a token. */
  connectEvents(): void {
    if (!this.token) throw new ApiError(0, 'unauthorized', '缺少设备 token，无法建立实时连接');
    this.disconnectEvents();
    const generation = ++this.sseGeneration;
    void this.openEvents(generation).catch((error) => {
      if (generation !== this.sseGeneration) return;
      const message = error instanceof Error ? error.message : String(error);
      this.emit('error', { code: 'stream-dropped', message });
    });
  }

  private async openEvents(generation: number): Promise<void> {
    const session = await this.ensureSecure();
    if (generation !== this.sseGeneration) return;
    // expo/fetch exposes a real streaming body. XHR's responseText keeps the
    // whole SSE stream for its lifetime (measured 8 MB after a few minutes),
    // and every later frame has to slice from that growing string.
    const streamingFetch = await loadStreamingFetch();
    if (generation !== this.sseGeneration) return;
    const connection = new SseConnection({
      url: joinUrl(this.baseUrl, '/v1/events'),
      headers: { 'x-dsh-session': session.id },
      ...(streamingFetch === undefined ? {} : { fetchImpl: streamingFetch }),
      minBackoffMs: this.minBackoffMs,
      maxBackoffMs: this.maxBackoffMs,
      onMessage: (message) => this.handleSseMessage(session.key, message),
      onHttpStatus: (status) => {
        if (status !== 401 && status !== 403) return;
        // 会话过期（电脑端重启）或设备被撤销：先丢掉会话重新握手，握手失败才报认证失效。
        if (this.secure === session) this.clearSecure();
        if (generation !== this.sseGeneration) return;
        setTimeout(() => {
          if (generation === this.sseGeneration) this.connectEvents();
        }, 1500);
      },
      onOpen: () => this.emit('open', undefined),
      onClose: (info) => this.emit('close', { willReconnect: info.willReconnect, error: info.error?.message }),
      onError: (error) => this.emit('error', { code: 'stream-dropped', message: error.message }),
    });
    this.sse = connection;
    connection.open();
  }

  /** Decrypt one `e2e` frame and dispatch the event it carries. */
  private handleSseMessage(key: Uint8Array, message: SseMessage): void {
    if (message.event !== 'e2e') {
      this.dispatchSseMessage(message);
      return;
    }
    let sealed: { s?: unknown; d?: unknown };
    try {
      sealed = JSON.parse(message.data) as { s?: unknown; d?: unknown };
    } catch {
      return;
    }
    if (typeof sealed?.s !== 'number' || typeof sealed?.d !== 'string') return;
    const bytes = b64uDecode(sealed.d);
    if (bytes === null) return;
    const opened = open(key, 1, sealed.s, bytes);
    if (opened === null) return;
    const text = decodeSealedText(opened);
    if (text === null) return;
    let inner: { event?: unknown; data?: unknown };
    try {
      inner = JSON.parse(text) as { event?: unknown; data?: unknown };
    } catch {
      return;
    }
    if (typeof inner?.event !== 'string') return;
    this.dispatchSseData(inner.event, inner.data);
  }

  /** Close the event stream and stop reconnecting. */
  disconnectEvents(): void {
    this.sseGeneration += 1;
    const connection = this.sse;
    this.sse = null;
    connection?.close();
  }

  /** Close the SSE stream and drop all subscribers. */
  disconnect(): void {
    this.disconnectEvents();
    this.clearSecure();
    this.handlers.clear();
  }

  private dispatchSseMessage(message: SseMessage): void {
    let data: unknown;
    try {
      data = JSON.parse(message.data);
    } catch {
      return; // Malformed frames are ignored (protocol 7).
    }
    this.dispatchSseData(message.event, data);
  }

  private dispatchSseData(event: string, data: unknown): void {
    if (!data || typeof data !== 'object') return;
    const payload = data as Record<string, unknown>;
    switch (event) {
      case 'hello': {
        const hello = payload as unknown as HelloPayload;
        this.emit('hello', hello);
        if (typeof hello.protocol === 'number' && hello.protocol !== PROTOCOL_VERSION) {
          this.emit('error', { code: 'protocol-unsupported', message: 'Host 协议版本不兼容' });
        }
        return;
      }
      case 'session.snapshot':
        this.emit('snapshot', payload as unknown as SnapshotPayload);
        return;
      case 'session.event': {
        const event = payload.event as SessionEvent | undefined;
        if (!event || typeof event !== 'object' || typeof event.type !== 'string') return;
        this.emit('event', payload as unknown as SessionEventPayload);
        return;
      }
      case 'session.assistant': {
        const frame = payload.frame as { type?: unknown } | undefined;
        if (!frame || typeof frame.type !== 'string') return;
        this.emit('assistant', payload as unknown as AssistantPayload);
        return;
      }
      case 'session.state':
        this.emit('state', payload as unknown as SessionStatePayload);
        return;
      case 'session.status':
        this.emit('status', payload as unknown as SessionStatusPayload);
        return;
      case 'session.added': {
        const row = payload.row as SessionRow | undefined;
        if (row && typeof row.sessionId === 'string') this.emit('listChanged', { kind: 'added', row });
        return;
      }
      case 'session.removed': {
        if (typeof payload.sessionId === 'string') this.emit('listChanged', { kind: 'removed', sessionId: payload.sessionId });
        return;
      }
      case 'approval.request': {
        const approval = payload as unknown as Approval;
        if (typeof approval.id === 'string') this.emit('approval', approval);
        return;
      }
      case 'approval.resolved': {
        if (typeof payload.id === 'string') {
          this.emit('approvalResolved', {
            id: payload.id,
            outcome: typeof payload.outcome === 'string' ? payload.outcome : 'rejected',
          });
        }
        return;
      }
      case 'question.request':
      case 'question.created': {
        const batch = payload as unknown as Question;
        if (typeof batch.id === 'string' && Array.isArray(batch.questions) && batch.questions.length > 0) {
          this.emit('question', batch);
        }
        return;
      }
      case 'question.resolved': {
        const resolved = payload as unknown as QuestionResolvedPayload;
        if (typeof resolved.id === 'string') {
          this.emit('questionResolved', {
            id: resolved.id,
            outcome: typeof resolved.outcome === 'string' ? resolved.outcome : 'answered',
          });
        }
        return;
      }
      case 'error': {
        const info = payload as unknown as SseErrorPayload;
        const code = typeof info.code === 'string' ? info.code : 'internal';
        this.emit('error', { code, message: typeof info.message === 'string' ? info.message : undefined });
        if (code === 'unauthorized' || code === 'protocol-unsupported') this.emit('unauthorized', undefined);
        return;
      }
      case 'subscription.closed':
        if (typeof payload.sessionId === 'string' && typeof payload.subscriptionId === 'string') {
          this.emit('subscriptionClosed', payload as unknown as SubscriptionClosedPayload);
        }
        return;
      case 'ping':
      case 'connection.replaced':
      default:
        // Unknown events must be ignored (protocol section 7).
        return;
    }
  }
}
