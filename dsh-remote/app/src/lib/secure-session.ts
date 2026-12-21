/**
 * secure-session.ts - 当前连接的端到端加密通道（给不经过 RemoteClient.request 的
 * 二进制下载 / 图片读取用）。
 *
 * RemoteClient 在握手成功后登记自己；断开时清掉。调用方拿到 `fetchBlob` 之后
 * 返回的对象和 expo/fetch 的 Response 形状一致（ok / status / headers.get /
 * body.getReader / arrayBuffer），只是 body 是解密后的明文帧。
 *
 * 同一台电脑可能有多个地址（当前连接用 baseUrl，另有 alt / 局域网 / 公网）。
 * 下载会先按线路选最快地址再改写 URL，所以判断「是不是这台电脑的 /v1 地址」
 * 要用整组 origins，不能只比当前 baseUrl；否则改写后的 URL 会被当成第三方链接，
 * 走去明文的原生下载器。
 */

export interface SecureReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(): Promise<void>;
}

export interface SecureBlobResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: { getReader(): SecureReader } | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface SecureChannel {
  baseUrl: string;
  /** 这台电脑已知的全部 origin（baseUrl 在前）。 */
  origins: string[];
  /** GET path + query (e.g. `/v1/sessions/x/file` + `format=bytes&path=...`) as an encrypted blob. */
  fetchBlob(
    path: string,
    query: string,
    range: string | undefined,
    signal?: AbortSignal,
    origin?: string,
  ): Promise<SecureBlobResponse>;
}

let activeChannel: SecureChannel | null = null;
/** 断开时也要记住是哪台电脑的地址：避免重连的空档把主机 URL 当第三方链接明文下载。 */
let knownHostOrigins: string[] = [];

function normalizeOrigins(value: string | string[] | undefined, fallback: string[]): string[] {
  const list = value === undefined ? [] : Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of [...fallback, ...list]) {
    const normalized = item.trim().replace(/\/+$/, '');
    if (normalized.length > 0 && !out.some((existing) => existing.toLowerCase() === normalized.toLowerCase())) {
      out.push(normalized);
    }
  }
  return out;
}

export function setSecureChannel(channel: SecureChannel | null): void {
  activeChannel = channel;
  if (channel !== null) {
    // 累计记住连过的电脑地址：切电脑/重连的空档也不会把主机 URL 当成第三方链接。
    knownHostOrigins = normalizeOrigins(channel.origins, [...knownHostOrigins, channel.baseUrl]);
  }
}

export function getSecureChannel(): SecureChannel | null {
  return activeChannel;
}

export function getKnownHostOrigins(): string[] {
  return knownHostOrigins;
}

export function hostOriginsFor(origins?: string[]): string[] {
  const channel = getSecureChannel();
  if (channel !== null) return normalizeOrigins(origins, [channel.baseUrl, ...channel.origins]);
  return normalizeOrigins(origins, knownHostOrigins);
}

/**
 * True when `url` points at the active host's `/v1/...` (so it must travel over
 * the encrypted channel). Other URLs (remote links, data:) are left alone.
 */
export function isHostV1Url(url: string, baseUrl?: string | string[]): boolean {
  const origins = normalizeOrigins(baseUrl, activeChannel === null ? knownHostOrigins : [activeChannel.baseUrl, ...activeChannel.origins]);
  return origins.some((base) => url.startsWith(base + '/v1/'));
}

/** Split a host URL into origin, path and query for the encrypted blob request. */
export function splitHostUrl(
  url: string,
  baseUrl?: string | string[],
): { origin: string; path: string; query: string } | null {
  const origins = normalizeOrigins(baseUrl, activeChannel === null ? knownHostOrigins : [activeChannel.baseUrl, ...activeChannel.origins]);
  for (const base of origins) {
    if (!url.startsWith(base + '/v1/')) continue;
    const rest = url.slice(base.length);
    const index = rest.indexOf('?');
    return index === -1
      ? { origin: base, path: rest, query: '' }
      : { origin: base, path: rest.slice(0, index), query: rest.slice(index + 1) };
  }
  return null;
}
