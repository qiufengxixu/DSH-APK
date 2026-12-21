/**
 * origin-race.ts - choose the address the app talks to.
 *
 * The same host answers on more than one address: a LAN IPv4 while the phone is
 * on the home Wi-Fi, a Tailscale one from anywhere, a public tunnel from
 * anywhere else. Pairing stores two of them, and until now the app always used
 * the one the QR named first, even when the phone was sitting next to the PC
 * and the LAN address was both faster and closer.
 *
 * `raceOrigins` asks every address for `/v1/health` at the same time and keeps
 * the best answer:
 *  - all probes run concurrently, so an address that is not reachable simply
 *    never wins and costs no extra wait,
 *  - the LAN class wins ties inside a short grace window, because a LAN answer
 *    that lands a few milliseconds after a relayed one is still the better link,
 *  - a first answer that is already the best class ends the race immediately,
 *  - with nothing reachable the caller keeps whatever it had: this module never
 *    throws and never blocks longer than `timeoutMs`.
 *
 * No React and no Expo imports, so node --test loads this module directly.
 */

/** Which kind of address an origin is; lower is preferred. */
export type OriginKind = 'loopback' | 'lan' | 'overlay' | 'public';

export const ORIGIN_HEALTH_PATH = '/v1/health';

/** Deadline for one probe. A reachable host answers in milliseconds. */
export const ORIGIN_RACE_TIMEOUT_MS = 1500;

/**
 * How long a slower-but-better-class answer may still win. Only paid when the
 * quickest answer is not already a LAN one (the common remote case).
 */
export const ORIGIN_RACE_GRACE_MS = 60;

/** How long one verdict is reused, so a foreground burst probes once. */
export const ORIGIN_RACE_TTL_MS = 5000;

/** Preference order: LAN first, then loopback (dev), overlay, public. */
const KIND_RANK: Record<OriginKind, number> = { lan: 0, loopback: 1, overlay: 2, public: 3 };

export function originRank(kind: OriginKind): number {
  return KIND_RANK[kind];
}

function hostOf(url: string): string {
  // Origins are already normalised to "http(s)://host[:port]"; a bare host is
  // accepted too so a test (or a caller) can pass either shape.
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(\[[^\]]+\]|[^/:?#]+)/i.exec(url.trim());
  return (match?.[1] ?? '').replace(/^\[|\]$/g, '').toLowerCase();
}

function isPrivateIPv4(host: string): boolean {
  return /^192\.168\./.test(host) || /^10\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

/**
 * Classifies an origin. Tailscale hands out 100.64/10 (CGNAT) addresses, which
 * is why the overlay check has to come before the generic "public" fallback.
 */
export function classifyOrigin(url: string | null | undefined): OriginKind {
  const host = hostOf(url ?? '');
  if (!host) return 'public';
  if (host === 'localhost' || host === '::1' || /^127\./.test(host)) return 'loopback';
  if (/\.ts\.net$/.test(host)) return 'overlay';
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return 'overlay';
  if (isPrivateIPv4(host) || /^169\.254\./.test(host)) return 'lan';
  if (/^\[?f[cd][0-9a-f]{2}:/i.test(host)) return 'lan';
  if (/\.local$/.test(host)) return 'lan';
  return 'public';
}

function trimOrigin(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\/+$/, '');
}

/** Trims, drops empties, de-duplicates (case-insensitive) and keeps the order. */
export function uniqueOrigins(origins: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of origins) {
    const value = trimOrigin(raw);
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/**
 * 明显是「临时隧道」的域名。
 *
 * 这类地址天生一次性：Cloudflare 快速隧道每次重启换一个域名，ngrok 的免费域名
 * 也一样。留着它们只会在列表里堆一串打不开的地址，所以除非宿主此刻正在用它，
 * 否则一律丢掉。
 */
const EPHEMERAL_PATTERNS = [
  /\.trycloudflare\.com$/,
  /\.ngrok-free\.app$/,
  /\.ngrok\.io$/,
  /\.ngrok\.app$/,
  /\.lhr\.life$/,
  /\.localhost\.run$/,
];

export function isEphemeralOrigin(url: string | null | undefined): boolean {
  const host = hostOf(url ?? '');
  if (!host) return false;
  return EPHEMERAL_PATTERNS.some((pattern) => pattern.test(host));
}

export interface PruneOriginsInput {
  /** 正在用的地址（一定保留）。 */
  baseUrl?: string | null;
  /** 宿主当前自报的地址：lanUrls / tailscaleUrl / publicUrl。 */
  advertised?: (string | null | undefined)[];
  /** 刚刚探测通 / 刚用来连上的地址。 */
  confirmed?: (string | null | undefined)[];
  /** 之前记着的地址：只有「永久性」的才会被留下。 */
  previous?: (string | null | undefined)[];
}

/**
 * 决定「这台电脑的地址」还剩哪几条。
 *
 * 规则来自用户 2026-12-05 的原话：**永久性且可用的保留，临时或已失效的删掉**。
 *
 * 保留：
 *  - 正在用的地址；
 *  - 宿主当前上报的地址（它自己说这些是它的门牌号）；
 *  - 刚验证过能通的地址；
 *  - 旧的 **Tailscale** 地址：绑定的是设备身份，电脑暂时没开 Tailscale 也仍然
 *    是有效的备用线路（用户明确要求留着）；
 *  - 永久性公网域名：只要宿主还上报着就自然在上面那条里。
 *
 * 丢弃：
 *  - 旧的局域网地址（换了路由器/搬家就作废）；
 *  - 临时隧道域名（*.trycloudflare.com 等），除非宿主此刻正在用它；
 *  - 其它既没被上报、也没验证过的地址。
 */
export function pruneOrigins(input: PruneOriginsInput): string[] {
  const advertised = uniqueOrigins(input.advertised ?? []);
  const keep = uniqueOrigins([input.baseUrl ?? '', ...(input.confirmed ?? []), ...advertised]);
  const protectedKeys = new Set(keep.map((item) => item.toLowerCase()));
  for (const raw of input.previous ?? []) {
    const value = trimOrigin(raw);
    if (!value) continue;
    const key = value.toLowerCase();
    if (protectedKeys.has(key)) continue;
    const kind = classifyOrigin(value);
    // Tailscale：设备级地址，作为备选永久保留（哪怕现在没开）。
    if (kind === 'overlay' && !isEphemeralOrigin(value)) {
      protectedKeys.add(key);
      keep.push(value);
    }
    // 其余（旧局域网 / 临时域名 / 其它公网）不保留。
  }
  return keep;
}

/** One health probe result. */
export interface OriginAttempt {
  origin: string;
  kind: OriginKind;
  ok: boolean;
  /** Milliseconds until the answer (or the deadline). */
  ms: number;
}

/** The verdict handed back to the store. */
export interface OriginChoice {
  origin: string;
  kind: OriginKind;
  /** Latency of the winning probe; 0 for a single-origin verdict. */
  ms: number;
  attempts: OriginAttempt[];
  /** False when the answer came from the cache or there was nothing to race. */
  probed: boolean;
}

export interface RaceResponse {
  ok?: boolean;
  status?: number;
}

export type RaceFetch = (
  url: string,
  init: { method: string; signal?: AbortSignal },
) => Promise<RaceResponse | Response | undefined | null>;

export interface RaceOptions {
  /** Defaults to global fetch. */
  fetch?: RaceFetch;
  timeoutMs?: number;
  graceMs?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface OriginRace {
  /** Never throws; resolves null when no origin answered. */
  race(origins: (string | null | undefined)[]): Promise<OriginChoice | null>;
  /** Forget the cached verdict (re-pair, tests). */
  reset(): void;
}

/** Picks the best verdict out of what has settled so far. */
function bestOf(attempts: OriginAttempt[]): OriginAttempt | null {
  let best: OriginAttempt | null = null;
  for (const attempt of attempts) {
    if (!attempt.ok) continue;
    if (best === null) {
      best = attempt;
      continue;
    }
    const rank = originRank(attempt.kind) - originRank(best.kind);
    if (rank < 0 || (rank === 0 && attempt.ms < best.ms)) best = attempt;
  }
  return best;
}

function toChoice(attempts: OriginAttempt[], probed: boolean): OriginChoice | null {
  const best = bestOf(attempts);
  if (best === null) return null;
  return { origin: best.origin, kind: best.kind, ms: best.ms, attempts, probed };
}

export function createOriginRace(options: RaceOptions = {}): OriginRace {
  const fetchImpl: RaceFetch =
    options.fetch ?? ((url, init) => globalThis.fetch(url, init as RequestInit));
  const timeoutMs = options.timeoutMs ?? ORIGIN_RACE_TIMEOUT_MS;
  const graceMs = options.graceMs ?? ORIGIN_RACE_GRACE_MS;
  const ttlMs = options.ttlMs ?? ORIGIN_RACE_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { key: string; at: number; choice: OriginChoice } | null = null;
  let pending: { key: string; promise: Promise<OriginChoice | null> } | null = null;

  /**
   * One concurrent probe. The losing branch of the race is never an unhandled
   * rejection: a failure resolves `ok: false` instead of throwing.
   */
  function start(
    origin: string,
    kind: OriginKind,
    live: AbortController[],
  ): Promise<OriginAttempt> {
    const controller = new AbortController();
    live.push(controller);
    const startedAt = now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const request = Promise.resolve()
      .then(() => fetchImpl(origin + ORIGIN_HEALTH_PATH, { method: 'GET', signal: controller.signal }))
      .then((response) => response?.ok === true, () => false);
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(false);
      }, timeoutMs);
    });
    return Promise.race([request, expired]).then((ok) => {
      if (timer !== undefined) clearTimeout(timer);
      return { origin, kind, ok, ms: now() - startedAt };
    });
  }

  function raceOnce(origins: string[]): Promise<OriginChoice | null> {
    return new Promise<OriginChoice | null>((resolve) => {
      const attempts: OriginAttempt[] = [];
      const live: AbortController[] = [];
      let settled = 0;
      let decided = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (): void => {
        if (decided) return;
        decided = true;
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        // Stop the probes that are still in flight: a losing LAN SYN on mobile
        // data would otherwise keep the radio awake for the whole deadline.
        for (const controller of live) {
          try {
            controller.abort();
          } catch {
            // Already settled.
          }
        }
        resolve(toChoice(attempts, true));
      };

      for (const origin of origins) {
        start(origin, classifyOrigin(origin), live).then((attempt) => {
          settled += 1;
          attempts.push(attempt);
          if (decided) return;
          // The best class already answered: no later answer can beat it.
          if (attempt.ok && originRank(attempt.kind) === 0) {
            finish();
            return;
          }
          // A good-but-not-best answer keeps the race open for one short window.
          if (attempt.ok && graceTimer === undefined) graceTimer = setTimeout(finish, graceMs);
          // Everything settled: nothing else can arrive, so decide now.
          if (settled === origins.length) finish();
        });
      }
    });
  }

  return {
    async race(origins) {
      const list = uniqueOrigins(origins);
      if (list.length === 0) return null;
      if (list.length === 1) {
        const only = list[0] as string;
        // Nothing to compare: keep the caller's address and skip the request.
        return { origin: only, kind: classifyOrigin(only), ms: 0, attempts: [], probed: false };
      }
      const key = list.join('|').toLowerCase();
      if (cached !== null && cached.key === key && now() - cached.at < ttlMs) {
        return { ...cached.choice, attempts: cached.choice.attempts.map((item) => ({ ...item })), probed: false };
      }
      if (pending !== null && pending.key === key) return pending.promise;
      const promise = raceOnce(list).then((choice) => {
        if (pending?.key === key) pending = null;
        if (choice !== null) cached = { key, at: now(), choice };
        return choice;
      });
      pending = { key, promise };
      return promise;
    },
    reset() {
      cached = null;
      pending = null;
    },
  };
}

/** The verdict shared by connect, restore and resume (one cache per app run). */
export const sharedOriginRace = createOriginRace();

/**
 * Convenience wrapper: races `origins` and returns the best reachable one, or
 * null when none answered. Passing options creates a throwaway race (tests).
 */
export function raceOrigins(
  origins: (string | null | undefined)[],
  options?: RaceOptions,
): Promise<OriginChoice | null> {
  return (options ? createOriginRace(options) : sharedOriginRace).race(origins);
}

/** Forget the shared verdict, e.g. after a re-pair. */
export function resetOriginRace(): void {
  sharedOriginRace.reset();
}

/** Suggested order for callers that want the winner first, then the rest. */
export function originsFromChoice(
  origins: (string | null | undefined)[],
  choice: OriginChoice | null,
): string[] {
  const list = uniqueOrigins(origins);
  if (choice === null) return list;
  return [choice.origin, ...list.filter((item) => item.toLowerCase() !== choice.origin.toLowerCase())];
}

/**
 * Adds freshly learned addresses to the ones already known, keeping the current
 * order (the address in use stays first) and dropping duplicates.
 *
 * The host advertises its own Tailscale address and public entry on every
 * `/v1/health` and `/v1/host`, so a re-paired or re-tunnelled host keeps being
 * reachable without the phone re-pairing: the app simply accumulates routes and
 * races them whenever it needs a link.
 */
export function mergeOrigins(
  known: (string | null | undefined)[],
  learned: (string | null | undefined)[],
): string[] {
  return uniqueOrigins([...uniqueOrigins(known), ...learned]);
}
