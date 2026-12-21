/**
 * link.mjs - how the phone's request actually reached this host.
 *
 * The app knows which base URL it used, but not what that URL travelled over:
 * on a Tailscale address the traffic is either a direct UDP path between the two
 * devices (hole punched through both NATs) or relayed by a DERP server, and the
 * difference is 20 ms versus 300 ms on a bad day. Only the host can tell, because
 * only the host can read `tailscale status --json`, where every peer carries
 * `CurAddr` (set for a direct endpoint) and `Relay` (the DERP region in use).
 *
 * Everything here is best effort: no CLI, no Tailscale, a timeout or a JSON shape
 * change all degrade to "unknown" instead of failing the request.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { platform } from "node:os";

/** Deadline for one `tailscale status --json` call. */
export const LINK_CLI_TIMEOUT_MS = 4000;

/** How long a CLI answer is reused (the app refreshes on demand). */
export const LINK_TTL_MS = 5000;

/** DERP regions we can name in the app; the rest fall back to the raw code. */
const DERP_NAMES = Object.freeze({
  ams: "阿姆斯特丹",
  bom: "孟买",
  dbi: "迪拜",
  den: "丹佛",
  dfw: "达拉斯",
  fra: "法兰克福",
  hel: "赫尔辛基",
  hkg: "香港",
  iad: "阿什本",
  jnb: "约翰内斯堡",
  lax: "洛杉矶",
  lhr: "伦敦",
  mad: "马德里",
  mia: "迈阿密",
  nai: "内罗毕",
  nue: "纽伦堡",
  nyc: "纽约",
  ord: "芝加哥",
  par: "巴黎",
  sao: "圣保罗",
  sea: "西雅图",
  sin: "新加坡",
  syd: "悉尼",
  tok: "东京",
  tor: "多伦多",
  waw: "华沙"
});

/** Human name for a DERP region code ("tok" -> "东京"). */
export function derpRegionName(code) {
  if (typeof code !== "string" || code.length === 0) return null;
  return DERP_NAMES[code.toLowerCase()] ?? code;
}

/** Strips the IPv4-mapped IPv6 prefix and any surrounding brackets. */
export function normalizeAddress(address) {
  if (typeof address !== "string") return "";
  return address.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:/, "");
}

/**
 * Which kind of address the host saw: a LAN client never went through Tailscale,
 * so there is no direct/relay question to answer for it.
 * @returns {"loopback"|"lan"|"tailscale"|"public"}
 */
export function classifyAddress(address) {
  const value = normalizeAddress(address);
  if (value === "") return "public";
  if (value === "::1" || /^127\./.test(value)) return "loopback";
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(value)) return "tailscale";
  if (/^192\.168\./.test(value) || /^10\./.test(value) || /^172\.(1[6-9]|2\d|3[01])\./.test(value)) return "lan";
  if (/^169\.254\./.test(value) || /^f[cd][0-9a-f]{2}:/.test(value)) return "lan";
  return "public";
}

/** Exe locations worth trying before falling back to PATH. */
function candidatePaths(configured) {
  const candidates = [];
  if (typeof configured === "string" && configured.trim().length > 0) candidates.push(configured.trim());
  if (typeof process.env.TAILSCALE_EXE === "string" && process.env.TAILSCALE_EXE.length > 0) {
    candidates.push(process.env.TAILSCALE_EXE);
  }
  if (platform() === "win32") {
    candidates.push("C:\\Program Files\\Tailscale\\tailscale.exe", "C:\\Program Files (x86)\\Tailscale\\tailscale.exe");
  } else if (platform() === "darwin") {
    candidates.push("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  }
  candidates.push("tailscale");
  return candidates;
}

/** Promisified `execFile` with a deadline; rejects with a code-bearing error. */
function execTailscale(exe, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(exe, ["status", "--json"], { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) {
          const code = error.code === "ENOENT"
            ? "not-installed"
            : error.killed === true || error.signal !== null ? "timeout" : "exec-failed";
          reject(Object.assign(new Error(error.message ?? "tailscale failed"), { code }));
          return;
        }
        resolve(String(stdout ?? ""));
      });
  });
}

/** Picks the peer entry whose TailscaleIPs contain `address`. */
function findPeer(peers, address) {
  for (const peer of peers) {
    const ips = Array.isArray(peer?.TailscaleIPs) ? peer.TailscaleIPs : [];
    if (ips.some((ip) => normalizeAddress(ip) === address)) return peer;
  }
  return null;
}

/**
 * @param {{
 *   tailscalePath?: string,
 *   timeoutMs?: number,
 *   ttlMs?: number,
 *   now?: () => number,
 *   run?: (exe: string, timeoutMs: number) => Promise<string>,
 *   exists?: (path: string) => boolean,
 *   logger?: {warn?: Function, debug?: Function}
 * }} [options]
 */
export function createLinkInspector(options = {}) {
  const timeoutMs = options.timeoutMs ?? LINK_CLI_TIMEOUT_MS;
  const ttlMs = options.ttlMs ?? LINK_TTL_MS;
  const now = options.now ?? Date.now;
  const run = options.run ?? execTailscale;
  const exists = options.exists ?? existsSync;
  const logger = options.logger;
  let cached = null;
  let inflight = null;

  /** Runs the CLI once per TTL and returns {self, peers} or an error code. */
  async function readStatus() {
    if (cached !== null && now() - cached.at < ttlMs) return cached.value;
    if (inflight !== null) return inflight;
    const attempt = (async () => {
      const candidates = candidatePaths(options.tailscalePath);
      let lastError = "not-installed";
      for (const exe of candidates) {
        const looksLikePath = exe.includes("\\") || exe.includes("/");
        if (looksLikePath && !exists(exe)) continue;
        try {
          const text = await run(exe, timeoutMs);
          const parsed = JSON.parse(text);
          // `tailscale status --json` spells these `Self` and `Peer`; older and
          // future shapes have been seen lower-cased, so accept both.
          const peerMap = parsed?.Peer ?? parsed?.peers;
          const peers = peerMap !== null && typeof peerMap === "object" ? Object.values(peerMap) : [];
          const self = parsed?.Self ?? parsed?.self ?? null;
          const value = { ok: true, self, peers };
          cached = { at: now(), value };
          return value;
        } catch (error) {
          const code = error?.code;
          lastError = code === "timeout" ? "timeout"
            : code === "not-installed" || code === "ENOENT" ? "not-installed"
            : "exec-failed";
          logger?.debug?.("dsh-remote: tailscale status via " + exe + " failed: " + (error?.message ?? error));
          // Only a missing binary is worth another path; a timeout or a broken
          // answer would just repeat on the next candidate.
          if (lastError !== "not-installed") break;
        }
      }
      const value = { ok: false, error: lastError };
      // A failure is cached as well: a host without Tailscale must not pay a
      // process launch per request.
      cached = { at: now(), value };
      return value;
    })();
    inflight = attempt;
    try {
      return await attempt;
    } finally {
      if (inflight === attempt) inflight = null;
    }
  }

  return {
    /**
     * @param {string} address socket address the host saw for this request
     * @returns {Promise<{address: string, via: string, direct: boolean|null,
     *   endpoint: string|null, relay: string|null, relayName: string|null,
     *   peer: {name: string|null, os: string|null, online: boolean|null,
     *   lastSeen: string|null}|null, tailscaleAvailable: boolean,
     *   error?: string, checkedAt: number}>}
     */
    async inspect(address) {
      const normalized = normalizeAddress(address);
      const via = classifyAddress(normalized);
      const base = {
        address: normalized,
        via,
        direct: null,
        endpoint: null,
        relay: null,
        relayName: null,
        peer: null,
        tailscaleAvailable: false,
        checkedAt: now()
      };
      // A LAN client never touched Tailscale: no need to launch the CLI.
      if (via === "lan" || via === "loopback") return { ...base, tailscaleAvailable: true };

      const status = await readStatus();
      if (status.ok !== true) return { ...base, error: status.error };

      const peer = findPeer(status.peers, normalized);
      const endpoint = typeof peer?.CurAddr === "string" && peer.CurAddr.length > 0 ? peer.CurAddr : null;
      const relay = typeof peer?.Relay === "string" && peer.Relay.length > 0 ? peer.Relay : null;
      return {
        ...base,
        tailscaleAvailable: true,
        // Direct and relay are mutually exclusive; a peer that is offline keeps
        // its last relay and no endpoint, which is exactly "unknown right now".
        direct: peer === null ? null : endpoint !== null,
        endpoint,
        relay,
        relayName: derpRegionName(relay),
        peer: peer === null ? null : {
          name: typeof peer.HostName === "string" ? peer.HostName : null,
          os: typeof peer.OS === "string" ? peer.OS : null,
          online: peer.Online === true,
          lastSeen: typeof peer.LastSeen === "string" ? peer.LastSeen : null
        }
      };
    },
    reset() {
      cached = null;
      inflight = null;
    }
  };
}
