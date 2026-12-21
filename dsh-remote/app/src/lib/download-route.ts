/**
 * download-route.ts - the LAN fast path for host downloads.
 *
 * A pairing usually carries two addresses for the same host: the one the app
 * paired with (often a Tailscale name that resolves through a relay) and a LAN
 * one that only answers on the same Wi-Fi. Downloads otherwise only ever use
 * `connection.baseUrl`, so a 136 MB file crawls through the relay while the
 * phone sits next to the PC.
 *
 * Before fetching a host-origin URL we ask the alternate origin for
 * `/v1/health` with a short deadline. A 200 means "the LAN is reachable", so the
 * request is rewritten onto it while the path, query and headers (including the
 * bearer token, which is built from the original URL) are kept. The answer is
 * cached for a minute so a burst of saves probes once, and every failure —
 * timeout, refused connection, non-200 — silently falls back to the original
 * URL: a slow download must never become an error.
 *
 * No React and no Expo imports, so node --test loads this module directly.
 */

import { publicLineName } from './link-label.ts';

/** Which link an address is; lower is closer. Kept local on purpose: this module
 * stays import-free so `node --test` can load it, and the test cross-checks the
 * order against origin-race's classifier so the two cannot drift apart. */
function linkRank(url: string | null | undefined): number {
  const host = (/^(?:[a-z][a-z0-9+.-]*:\/\/)?(\[[^\]]+\]|[^/:?#]+)/i.exec((url ?? '').trim())?.[1] ?? '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (host === 'localhost' || /^127\./.test(host)) return 1;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return 2;
  if (/^192\.168\./.test(host) || /^10\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return 0;
  return 3;
}

/**
 * True when `alt` is a closer link than `base`. The store prefers the LAN
 * address, so the alternate is usually the slower relay: a save must not be
 * moved onto it.
 */
export function preferAlt(base: string | null | undefined, alt: string | null | undefined): boolean {
  return linkRank(alt) < linkRank(base);
}

/**
 * Which link actually carried the bytes; shown on the progress card.
 *
 * 直接写用户能对上的三种连接方式（和设置页的「连接方式」同一套说法）：
 * 局域网 / Tailscale / 公网（樱花 frp、Cloudflare 隧道、自己的域名都算公网）。
 */
export type DownloadRoute = 'lan' | 'tailscale' | 'public';

/** The host part of a URL-ish string, lowercased, brackets stripped. */
function hostOf(value: string | null | undefined): string {
  return (/^(?:[a-z][a-z0-9+.-]*:\/\/)?(\[[^\]]+\]|[^/:?#]+)/i.exec((value ?? '').trim())?.[1] ?? '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
}

/**
 * 这条线路在界面上叫什么。设置页那张「连接方式」卡片写的是具体名字
 * （局域网直连 / Tailscale / 樱花 frp / Cloudflare 隧道），下载进度条用同一套，
 * 不再让用户看到「公网」却不知道是哪个入口。
 */
function routeName(kind: DownloadRoute, url: string): string {
  if (kind === 'lan') return '局域网直连';
  if (kind === 'tailscale') return 'Tailscale';
  return publicLineName(url);
}

/**
 * 进度条那颗小胶囊用的**短名**：卡片只有 320dp，还要放文件名、进度、速率和「取消」，
 * 「Cloudflare 隧道」「localhost.run」「局域网直连」这类会挤掉文件名（用户 2026-12-09：
 * 「有些写的是不是太长了」）。设置页仍用全名，那里有一整行。
 */
const SHORT_LABELS: Record<string, string> = {
  局域网直连: '局域网',
  'Cloudflare 隧道': 'CF 隧道',
  'localhost.run': 'localhost',
};

export function shortRouteLabel(route: DownloadRoute, fullLabel?: string): string {
  if (route === 'lan') return '局域网';
  if (route === 'tailscale') return 'Tailscale';
  const name = (fullLabel ?? '').trim();
  if (name.length === 0) return '公网';
  return SHORT_LABELS[name] ?? name;
}

const PRIVATE_V4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const TAILSCALE_V4 = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;

/** Classify one origin into the three names the UI uses. */
export function classifyRoute(address: string | null | undefined): DownloadRoute {
  const host = hostOf(address);
  if (!host) return 'public';
  if (host === 'localhost' || host === '::1' || /^127\./.test(host)) return 'lan';
  if (/\.ts\.net$/.test(host) || TAILSCALE_V4.test(host)) return 'tailscale';
  if (PRIVATE_V4.test(host) || /^169\.254\./.test(host) || /\.local$/.test(host) || /^\[?f[cd][0-9a-f]{2}:/i.test(host)) {
    return 'lan';
  }
  return 'public';
}

export const ALT_HEALTH_PATH = '/v1/health';

/** Deadline for the reachability probe: a LAN answer arrives in milliseconds. */
export const ALT_PROBE_TIMEOUT_MS = 1200;

/** How long a probe answer (reachable or not) is reused. */
export const ALT_PROBE_TTL_MS = 60_000;

/** What a caller needs to know before it starts fetching. */
export interface DownloadRouteResult {
  /** URL to fetch: the alternate origin when the probe succeeded, else `url`. */
  url: string;
  /** 这条下载走的是哪一类连接；宿主文件且能分类时才有。 */
  route?: DownloadRoute;
  /** 界面上显示的具体名字（局域网 / Tailscale / 樱花 frp / Cloudflare 隧道 / 公网）。 */
  label?: string;
}

function trimOrigin(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\/+$/, '');
}

/** True when `url` points inside `base`'s origin (paths only, never a bare origin). */
export function isHostOrigin(url: string | null | undefined, base: string | null | undefined): boolean {
  const value = (url ?? '').trim().toLowerCase();
  const root = trimOrigin(base).toLowerCase();
  if (!value || !root) return false;
  return value.startsWith(root + '/');
}

/**
 * Moves a host-origin URL onto `alt`, keeping path, query and fragment.
 * Anything else — a third-party URL, a missing alternate, an alternate that is
 * the paired origin itself — is returned untouched.
 */
export function rewriteToAlt(
  url: string,
  base: string | null | undefined,
  alt: string | null | undefined,
): string {
  const value = (url ?? '').trim();
  const root = trimOrigin(base);
  const other = trimOrigin(alt);
  if (!value || !root || !other) return url;
  if (other.toLowerCase() === root.toLowerCase()) return url;
  if (!isHostOrigin(value, root)) return url;
  return other + value.slice(root.length);
}

/* ---------------------------------------------------------------- probe */

/** The slice of a fetch response the probe needs (injectable for tests). */
export interface AltProbeResponse {
  ok?: boolean;
  status?: number;
}

export type AltProbeFetch = (
  url: string,
  init: { method: string; signal?: AbortSignal },
) => Promise<AltProbeResponse | Response | undefined | null>;

export interface AltProbeOptions {
  /** Defaults to global fetch. */
  fetch?: AltProbeFetch;
  timeoutMs?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface AltProbe {
  /** True when `<alt>/v1/health` answered 200. Cached; never throws. */
  probe(alt: string): Promise<boolean>;
  /** Forget the cached answer (re-pair, tests). */
  reset(): void;
}

/**
 * A reachability probe with a one-entry cache. `fetch` is injectable so the
 * cache and the timeout can be tested without a network.
 */
export function createAltProbe(options: AltProbeOptions = {}): AltProbe {
  const fetchImpl: AltProbeFetch =
    options.fetch ?? ((url, init) => globalThis.fetch(url, init as RequestInit));
  const timeoutMs = options.timeoutMs ?? ALT_PROBE_TIMEOUT_MS;
  const ttlMs = options.ttlMs ?? ALT_PROBE_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { alt: string; ok: boolean; at: number } | null = null;
  let pending: { alt: string; promise: Promise<boolean> } | null = null;

  async function run(root: string): Promise<boolean> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The losing branch of the race must never surface as an unhandled
    // rejection, so the request resolves false instead of throwing.
    const request = Promise.resolve()
      .then(() => fetchImpl(root + ALT_HEALTH_PATH, { method: 'GET', signal: controller.signal }))
      .then((response) => response?.ok === true, () => false);
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(false);
      }, timeoutMs);
    });
    try {
      return await Promise.race([request, expired]);
    } catch {
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    async probe(alt) {
      const root = trimOrigin(alt);
      if (!root) return false;
      if (cached && cached.alt === root && now() - cached.at < ttlMs) return cached.ok;
      if (pending && pending.alt === root) return pending.promise;
      const promise = run(root).then((ok) => {
        cached = { alt: root, ok, at: now() };
        if (pending?.alt === root) pending = null;
        return ok;
      });
      pending = { alt: root, promise };
      return promise;
    },
    reset() {
      cached = null;
      pending = null;
    },
  };
}

/** The probe shared by every save (one cache per app run). */
export const sharedAltProbe = createAltProbe();

/**
 * Decides where a download should go. Only a host-origin URL with a usable
 * alternate origin is probed; everything else is handed back untouched and
 * without a route label. Never throws.
 */
export async function resolveDownloadRoute(
  url: string,
  base: string | null | undefined,
  alt: string | null | undefined,
  probe: AltProbe = sharedAltProbe,
): Promise<DownloadRouteResult> {
  const rewritten = rewriteToAlt(url, base, alt);
  /** 统一出口：把「实际用的地址 + 类别 + 具体名字」一起交出去。 */
  const describe = (target: string): DownloadRouteResult => {
    const kind = classifyRoute(target);
    return { url: target, route: kind, label: routeName(kind, target) };
  };
  if (rewritten === url) {
    // 没有可用的备用地址：仍然把「这条走的是哪种连接」告诉界面，只是没得选。
    return isHostOrigin(url, base) ? describe(url) : { url };
  }
  // Only a closer address is worth a probe. The store prefers the LAN one, so
  // the alternate is often the slower relay: rewriting onto it would undo the
  // fast path instead of adding one.
  if (!preferAlt(base, alt)) return describe(url);
  let reachable = false;
  try {
    reachable = await probe.probe(alt ?? '');
  } catch {
    reachable = false;
  }
  return reachable ? describe(rewritten) : describe(url);
}
