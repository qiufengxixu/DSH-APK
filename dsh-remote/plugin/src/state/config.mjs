/**
 * Plugin configuration: a plain object passed straight through the Cordis
 * patch layer. No Config schema is declared, so cordis hands us the patch
 * config untouched; unknown keys are ignored rather than fatal.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

/** Wire protocol version implemented by this plugin (docs/protocol.md v1). */
export const PROTOCOL_VERSION = 1;

/** Default TCP port for the LAN listener. */
export const DEFAULT_PORT = 8790;

const LOG_LEVELS = ["debug", "info", "warn", "error", "silent"];

/** Runtime configuration defaults. */
export const DEFAULT_CONFIG = Object.freeze({
  port: DEFAULT_PORT,
  host: "0.0.0.0",
  pairingTtlMs: 10 * 60 * 1000,
  deviceTtlDays: 30,
  logLevel: "info",
  /** "none" | "static" | "cloudflare" — how the listener reaches the internet. */
  tunnel: "none",
  /** Host-local dashboard the phone can open through /v1/panel ("" disables it). */
  panelUrl: "http://127.0.0.1:8788",
  /** Check GitHub Releases and self-update the plugin; restart DSH to apply. */
  autoUpdate: true,
  /** GitHub repository whose Releases carry the plugin package. */
  updateRepo: "qiufengxixu/dsh-remote-alt"
});

/** Accepted values for config.tunnel. */
const TUNNEL_MODES = ["none", "static", "cloudflare"];

function parsePort(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_PORT;
  const port = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(
      "dsh-remote: invalid config.port " + JSON.stringify(value) +
      " (expected an integer 0-65535; 0 picks a random free port)"
    );
  }
  return port;
}

function parsePositive(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error("dsh-remote: invalid config." + name + " " + JSON.stringify(value) + " (expected a positive number)");
  }
  return number;
}

function optionalString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Validate `config.publicUrl`: an http(s) base URL without query or fragment.
 * Returns undefined for empty input so `tunnel: "cloudflare"` can leave it unset.
 */
function parsePublicUrl(value) {
  const text = optionalString(value);
  if (text === undefined) return undefined;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error("dsh-remote: invalid config.publicUrl " + JSON.stringify(text) + " (expected http(s)://host[:port][/path])");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("dsh-remote: invalid config.publicUrl " + JSON.stringify(text) + " (only http and https are supported)");
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error("dsh-remote: invalid config.publicUrl " + JSON.stringify(text) + " (drop the query string and fragment)");
  }
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
}

/**
 * Validate `config.panelUrl`: the http(s) base URL of a host-local dashboard the
 * phone opens through `/v1/panel`. `false` or an empty string disables the proxy
 * (and the capability advertisement that goes with it).
 */
function parsePanelUrl(value) {
  if (value === false || value === null) return undefined;
  if (typeof value === "string" && value.trim().length === 0) return undefined;
  const text = optionalString(value) ?? DEFAULT_CONFIG.panelUrl;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error("dsh-remote: invalid config.panelUrl " + JSON.stringify(text) + " (expected http(s)://host[:port])");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("dsh-remote: invalid config.panelUrl " + JSON.stringify(text) + " (only http and https are supported)");
  }
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
}

/**
 * Tunnel mode. A `publicUrl` alone is NOT enough: retired DSH Remote versions
 * stored a `publicUrl` next to a `cloudflare` block, and those profiles must keep
 * starting without silently publishing an endpoint. Publishing is opt-in via
 * `tunnel: "static"` (or "cloudflare" for the built-in quick tunnel).
 */
function parseTunnelMode(value, publicUrl) {
  const text = optionalString(value);
  if (text === undefined) return DEFAULT_CONFIG.tunnel;
  const mode = text.toLowerCase();
  if (!TUNNEL_MODES.includes(mode)) {
    throw new Error("dsh-remote: invalid config.tunnel " + JSON.stringify(text) + " (expected one of " + TUNNEL_MODES.join(", ") + ")");
  }
  if (mode === "static" && publicUrl === undefined) {
    throw new Error("dsh-remote: config.tunnel \"static\" requires config.publicUrl");
  }
  return mode;
}

/**
 * `config.allowReadPaths`: extra directories the phone may download from, on top
 * of each session's working directory. Absolute paths only; `..` is resolved so a
 * whitelist entry cannot smuggle in a parent directory by accident.
 */
function parseReadPaths(value) {
  if (value === undefined || value === null || value === false) return [];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const entry of list) {
    const text = optionalString(entry);
    if (text === undefined) continue;
    if (!isAbsolute(text)) {
      throw new Error("dsh-remote: invalid config.allowReadPaths entry " + JSON.stringify(text) + " (expected an absolute path)");
    }
    const resolved = resolve(text);
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

/**
 * Normalize the Cordis patch config. Unknown keys (including retired tunnel
 * settings) are ignored so existing profiles still start after an upgrade.
 * @param {Record<string, unknown>|undefined} raw
 */
export function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === "object" ? raw : {};
  const host = optionalString(source.host) ?? DEFAULT_CONFIG.host;
  const requestedLevel = optionalString(source.logLevel);
  const logLevel = LOG_LEVELS.includes(requestedLevel) ? requestedLevel : DEFAULT_CONFIG.logLevel;
  const publicUrl = parsePublicUrl(source.publicUrl);
  return {
    port: parsePort(source.port),
    host,
    pairingTtlMs: parsePositive(source.pairingTtlMs, DEFAULT_CONFIG.pairingTtlMs, "pairingTtlMs"),
    deviceTtlDays: parsePositive(source.deviceTtlDays, DEFAULT_CONFIG.deviceTtlDays, "deviceTtlDays"),
    logLevel,
    dshHome: optionalString(source.dshHome),
    dataDir: optionalString(source.dataDir),
    tunnel: parseTunnelMode(source.tunnel, publicUrl),
    publicUrl,
    panelUrl: parsePanelUrl(source.panelUrl),
    // Where the Tailscale CLI lives. Empty means "look in the usual places
    // (Program Files, /Applications) and then on PATH".
    tailscalePath: optionalString(source.tailscalePath),
    // Directories the phone may download from besides the session's cwd.
    allowReadPaths: parseReadPaths(source.allowReadPaths),
    // Downloading cloudflared is on by default; set false on air-gapped hosts and
    // point DSH_REMOTE_CLOUDFLARED (or config.tunnel: "static") at a local copy.
    cloudflaredAutoDownload: source.cloudflaredAutoDownload !== false,
    // Self-update is on by default; turn it off on machines that must not
    // reach GitHub or should be updated manually.
    autoUpdate: source.autoUpdate !== false,
    updateRepo: optionalString(source.updateRepo) ?? DEFAULT_CONFIG.updateRepo,
    snapshotMessages: parsePositive(source.snapshotMessages, 100, 'snapshotMessages')
  };
}

/**
 * Build a leveled logger on top of the Cordis logger. Never throws: a missing
 * or partial logger degrades to a no-op.
 * @param {{debug?: Function, info?: Function, warn?: Function, error?: Function}|undefined} base
 * @param {"debug"|"info"|"warn"|"error"|"silent"} level
 */
export function createLogger(base, level) {
  const names = /** @type {const} */ (["debug", "info", "warn", "error"]);
  const threshold = level === "silent" ? names.length : names.indexOf(level);
  const sink = {
    debug: base?.debug ?? base?.info,
    info: base?.info,
    warn: base?.warn ?? base?.info,
    error: base?.error ?? base?.warn ?? base?.info
  };
  const make = (wanted) => (...args) => {
    const rank = names.indexOf(wanted);
    if (rank < threshold) return;
    try {
      const fn = sink[wanted];
      if (typeof fn === "function") fn.apply(base, args);
    } catch {
      // Logging must never break a request or the listener.
    }
  };
  return {
    level,
    debug: make("debug"),
    info: make("info"),
    warn: make("warn"),
    error: make("error")
  };
}

/**
 * Read the version out of the plugin package.json next to the source tree.
 * @param {string} pluginRoot absolute plugin directory
 * @returns {Promise<string>}
 */
export async function readPluginVersion(pluginRoot) {
  try {
    const text = await readFile(join(pluginRoot, "package.json"), "utf8");
    const parsed = JSON.parse(text);
    if (typeof parsed?.version === "string" && parsed.version.length > 0) return parsed.version;
  } catch {
    // Fall through to the compile-time default.
  }
  return "0.1.0";
}
