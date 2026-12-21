/**
 * Optional public entry for DSH Remote.
 *
 * The LAN listener is what the app talks to; on its own it is only reachable
 * from the same network (or from an overlay such as Tailscale). This module adds
 * two ways to publish that listener on the internet WITHOUT a VPN:
 *
 *  - `static`:  you already run a public tunnel / reverse proxy (frp, SakuraFrp,
 *               ngrok, your own nginx) and hand us the https base URL.
 *  - `cloudflare`: we spawn a Cloudflare quick tunnel (`cloudflared`) pointed at
 *               the loopback listener and pick up the `https://<name>.trycloudflare.com`
 *               host it prints. Nothing to sign up for; the host changes on
 *               every restart, which is fine because the pairing QR is rebuilt.
 *
 * Why a watchdog: a quick tunnel can lose every edge connection while the
 * `cloudflared` process stays alive. The process exit hook never fires, the
 * hostname is reclaimed by Cloudflare, and the phone gets error 1016. We poll
 * cloudflared's own metrics endpoint (`/ready`) instead of trusting the PID, and
 * restart the tunnel when it reports zero ready connections.
 *
 * No third-party runtime dependencies: node:child_process + node:https only.
 */
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { join } from "node:path";
import { tmpdir } from "node:os";

/** A downloaded binary smaller than this is an error page, not cloudflared. */
const MIN_BINARY_BYTES = 8 * 1024 * 1024;

/** Hostname shape Cloudflare quick tunnels hand out. */
const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/;

/** cloudflared prints this when its local metrics/health server is up. */
const METRICS_ADDRESS = /Starting metrics server on 127\.0\.0\.1:(\d+)/;

/** How long to wait for the public hostname before giving up on one attempt. */
const START_TIMEOUT_MS = 60000;

/** Watchdog cadence. Two consecutive unhealthy probes restart the tunnel. */
const WATCHDOG_INTERVAL_MS = 45000;
const WATCHDOG_FAILURES = 2;

/** Restart backoff ceiling. */
const MAX_RESTART_DELAY_MS = 30000;

/**
 * Mirrors the download order used by the reference implementation: an explicit
 * override wins, then the official release asset, then a couple of mirrors that
 * are reachable from mainland China.
 * @param {Record<string, string|undefined>} env
 * @param {string} platform
 */
export function cloudflaredUrls(env, platform) {
  const custom = String(env.DSH_REMOTE_CLOUDFLARED_URL ?? "").trim();
  const arch = platform === "win32" ? "windows-amd64" : platform === "darwin" ? "darwin-amd64" : "linux-amd64";
  const fileName = platform === "win32" ? `cloudflared-${arch}.exe` : `cloudflared-${arch}`;
  const urls = [];
  if (custom.length > 0) urls.push(custom);
  urls.push("https://github.com/cloudflare/cloudflared/releases/latest/download/" + fileName);
  urls.push("https://ghproxy.net/https://github.com/cloudflare/cloudflared/releases/latest/download/" + fileName);
  urls.push("https://gh-proxy.com/https://github.com/cloudflare/cloudflared/releases/latest/download/" + fileName);
  return urls;
}

/** @param {string} file */
async function fileSize(file) {
  try {
    const info = await stat(file);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

/**
 * Stream a URL to disk, following redirects. Throws on non-200.
 * @param {string} url
 * @param {string} destination
 * @param {number} [redirectsLeft]
 */
function downloadTo(url, destination, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith("https:") ? httpsGet : httpGet;
    const request = client(url, { headers: { "user-agent": "dsh-remote" } }, (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && typeof response.headers.location === "string" && redirectsLeft > 0) {
        response.resume();
        const next = new URL(response.headers.location, url).toString();
        downloadTo(next, destination, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error("HTTP " + status + " for " + url));
        return;
      }
      const out = createWriteStream(destination);
      response.pipe(out);
      out.on("finish", () => out.close(() => resolve(undefined)));
      out.on("error", reject);
      response.on("error", reject);
    });
    request.on("error", reject);
    request.setTimeout(120000, () => request.destroy(new Error("timeout downloading " + url)));
  });
}

/**
 * One quick tunnel attempt plus the supervisor state around it.
 */
export class PublicTunnel {
  /**
   * @param {{
   *   mode: "none"|"static"|"cloudflare",
   *   publicUrl?: string|undefined,
   *   port: () => number,
   *   dataDir: string,
   *   logger: {info: Function, warn: Function, error: Function, debug: Function},
   *   env?: Record<string, string|undefined>,
   *   spawnImpl?: typeof spawn,
   *   autoDownload?: boolean,
   *   watchdogIntervalMs?: number
   * }} options
   */
  constructor(options) {
    this.mode = options.mode;
    this.staticUrl = typeof options.publicUrl === "string" ? trimBaseUrl(options.publicUrl) : undefined;
    this.portOf = options.port;
    this.dataDir = options.dataDir;
    this.logger = options.logger;
    this.env = options.env ?? process.env;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.autoDownload = options.autoDownload !== false;
    this.watchdogIntervalMs = options.watchdogIntervalMs ?? WATCHDOG_INTERVAL_MS;
    /** @type {string|undefined} */
    this.url = this.mode === "static" ? this.staticUrl : undefined;
    /** @type {import("node:child_process").ChildProcess|undefined} */
    this.child = undefined;
    this.metricsPort = undefined;
    this.started = false;
    this.status = this.mode === "none" ? "off" : this.mode === "static" ? (this.url === undefined ? "error" : "ready") : "idle";
    this.lastError = undefined;
    this.restarts = 0;
    this.startRetries = 0;
    this.restartTimer = undefined;
    this.retryTimer = undefined;
    this.watchdogTimer = undefined;
    this.unhealthyProbes = 0;
    this.stopping = false;
    this.metricsRequest = undefined;
  }

  /** @returns {Promise<string|undefined>} public base URL once available */
  async start() {
    this.stopping = false;
    this.started = true;
    if (this.mode === "none") return undefined;
    if (this.mode === "static") {
      if (this.url === undefined) {
        this.status = "error";
        this.lastError = "config.publicUrl is required when config.tunnel is \"static\"";
        this.logger.warn("dsh remote: " + this.lastError);
        return undefined;
      }
      this.status = "ready";
      this.logger.info("dsh remote: public entry " + this.url + " (static)");
      return this.url;
    }
    try {
      const url = await this.spawnOnce();
      this.status = "ready";
      this.lastError = undefined;
      this.startRetries = 0;
      this.startWatchdog();
      return url;
    } catch (error) {
      this.status = "error";
      this.lastError = error instanceof Error ? error.message : String(error);
      this.logger.warn("dsh remote: cloudflare tunnel failed: " + this.lastError);
      // First boot on a bad network (or without the binary yet) must not leave the
      // public entry dead until the next DSH restart: keep retrying with backoff.
      this.scheduleStartRetry();
      return undefined;
    }
  }

  /**
   * Retry a failed first start. Slower than the supervised restart because a
   * failure here is usually a download or DNS problem, not a dropped tunnel.
   */
  scheduleStartRetry() {
    if (this.stopping || this.mode !== "cloudflare") return;
    if (this.retryTimer !== undefined) return;
    this.startRetries = (this.startRetries ?? 0) + 1;
    const delay = Math.min(15 * 60 * 1000, 30000 * Math.pow(2, Math.min(this.startRetries - 1, 5)));
    this.logger.info("dsh remote: retrying the public entry in " + Math.round(delay / 1000) + "s");
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.stopping) return;
      void this.start();
    }, delay);
    if (typeof this.retryTimer.unref === "function") this.retryTimer.unref();
  }

  /** Path the binary is expected at, mirroring the data directory layout. */
  binaryPath() {
    return join(this.dataDir, "bin", process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
  }

  /** @returns {Promise<{exe: string, source: "config"|"path"|"download"}|undefined>} */
  async resolveBinary() {
    const configured = typeof this.env.DSH_REMOTE_CLOUDFLARED === "string" ? this.env.DSH_REMOTE_CLOUDFLARED.trim() : "";
    if (configured.length > 0 && (await fileSize(configured)) >= MIN_BINARY_BYTES) {
      return { exe: configured, source: "config" };
    }
    const own = this.binaryPath();
    if ((await fileSize(own)) >= MIN_BINARY_BYTES) return { exe: own, source: "download" };
    // A cloudflared on PATH is fine too: do not re-download what the user has.
    const pathDirs = String(this.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
    for (const dir of pathDirs) {
      if (dir.trim().length === 0) continue;
      const candidate = join(dir.trim(), process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
      if ((await fileSize(candidate)) >= MIN_BINARY_BYTES) return { exe: candidate, source: "path" };
    }
    return undefined;
  }

  /** Download cloudflared into `<dataDir>/bin` if it is not available yet. */
  async ensureBinary() {
    const existing = await this.resolveBinary();
    if (existing !== undefined) return existing;
    if (!this.autoDownload) return undefined;
    const target = this.binaryPath();
    await mkdir(join(this.dataDir, "bin"), { recursive: true });
    const partial = join(tmpdir(), "cloudflared-partial-" + process.pid + (process.platform === "win32" ? ".exe" : ""));
    const failures = [];
    for (const url of cloudflaredUrls(this.env, process.platform)) {
      try {
        this.logger.info("dsh remote: downloading cloudflared from " + url);
        await downloadTo(url, partial);
        const size = await fileSize(partial);
        if (size < MIN_BINARY_BYTES) throw new Error("only " + size + " bytes");
        await rm(target, { force: true });
        await rename(partial, target);
        if (process.platform !== "win32") await chmod(target, 0o755);
        return { exe: target, source: "download" };
      } catch (error) {
        failures.push(url + ": " + (error instanceof Error ? error.message : String(error)));
        await rm(partial, { force: true });
      }
    }
    this.lastError = "could not download cloudflared; put the binary at " + target + " or set DSH_REMOTE_CLOUDFLARED";
    this.logger.warn("dsh remote: " + this.lastError + " (" + failures.join(" | ") + ")");
    return undefined;
  }

  /** Spawn one cloudflared process and resolve with the public hostname. */
  async spawnOnce() {
    const binary = await this.ensureBinary();
    if (binary === undefined) throw new Error(this.lastError ?? "cloudflared binary is unavailable");
    // Quick tunnels terminate TLS at Cloudflare's edge and talk plain HTTP to us.
    const args = ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", "http://127.0.0.1:" + this.portOf()];
    this.logger.debug("dsh remote: spawning " + binary.exe + " " + args.join(" "));
    const child = this.spawnImpl(binary.exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    return await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("cloudflared did not publish a hostname within " + Math.round(START_TIMEOUT_MS / 1000) + "s"));
        this.killChild();
      }, START_TIMEOUT_MS);
      if (typeof timer.unref === "function") timer.unref();

      const onChunk = (chunk) => {
        const text = String(chunk);
        const metrics = METRICS_ADDRESS.exec(text);
        if (metrics !== null) this.metricsPort = Number(metrics[1]);
        const url = QUICK_TUNNEL_URL.exec(text);
        if (url !== null && !settled) {
          settled = true;
          clearTimeout(timer);
          this.url = url[0];
          this.logger.info("dsh remote: cloudflare tunnel " + this.url);
          resolve(this.url);
        }
      };
      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.on("exit", (code, signal) => {
        this.child = undefined;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("cloudflared exited early (code " + String(code) + ", signal " + String(signal) + ")"));
          return;
        }
        // A tunnel that dies after it published a URL is restarted by the supervisor.
        this.scheduleRestart("cloudflared exited (code " + String(code) + ")");
      });
    });
  }

  /** Poll cloudflared's own `/ready` so a silently dead tunnel gets restarted. */
  startWatchdog() {
    if (this.watchdogTimer !== undefined) return;
    this.watchdogTimer = setInterval(() => void this.probeHealth(), this.watchdogIntervalMs);
    if (typeof this.watchdogTimer.unref === "function") this.watchdogTimer.unref();
  }

  async probeHealth() {
    if (this.metricsPort === undefined || this.stopping) return;
    const healthy = await new Promise((resolve) => {
      const request = httpGet({ host: "127.0.0.1", port: this.metricsPort, path: "/ready", timeout: 8000 }, (response) => {
        response.resume();
        resolve((response.statusCode ?? 0) === 200);
      });
      this.metricsRequest = request;
      request.on("timeout", () => request.destroy());
      request.on("error", () => resolve(false));
    });
    this.metricsRequest = undefined;
    if (healthy) {
      this.unhealthyProbes = 0;
      return;
    }
    this.unhealthyProbes += 1;
    this.logger.warn("dsh remote: tunnel health probe failed (" + this.unhealthyProbes + "/" + WATCHDOG_FAILURES + ")");
    if (this.unhealthyProbes >= WATCHDOG_FAILURES) {
      this.unhealthyProbes = 0;
      this.logger.warn("dsh remote: restarting a dead quick tunnel (hostname was reclaimed)");
      this.url = undefined;
      this.killChild();
      this.scheduleRestart("health probe failed");
    }
  }

  scheduleRestart(reason) {
    if (this.stopping || this.mode !== "cloudflare") return;
    if (this.restartTimer !== undefined) return;
    this.restarts += 1;
    const delay = Math.min(MAX_RESTART_DELAY_MS, 1000 * Math.pow(2, Math.min(this.restarts, 5)));
    this.status = "restarting";
    this.logger.warn("dsh remote: " + reason + "; restarting tunnel in " + delay + "ms");
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.restart();
    }, delay);
    if (typeof this.restartTimer.unref === "function") this.restartTimer.unref();
  }

  /** Restart the quick tunnel; resolves with the new URL (or undefined on failure). */
  async restart() {
    if (this.mode !== "cloudflare" || this.stopping) return undefined;
    this.killChild();
    this.metricsPort = undefined;
    this.url = undefined;
    try {
      const url = await this.spawnOnce();
      this.status = "ready";
      this.lastError = undefined;
      this.startWatchdog();
      return url;
    } catch (error) {
      this.status = "error";
      this.lastError = error instanceof Error ? error.message : String(error);
      this.logger.warn("dsh remote: tunnel restart failed: " + this.lastError);
      this.scheduleRestart("restart failed");
      return undefined;
    }
  }

  killChild() {
    const child = this.child;
    this.child = undefined;
    if (child === undefined) return;
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }

  /** @returns {{mode: string, status: string, url: string|null, restarts: number, error: string|null}} */
  snapshot() {
    return {
      mode: this.mode,
      status: this.stopping ? "off" : this.status,
      url: this.url ?? null,
      restarts: this.restarts,
      error: this.lastError ?? null
    };
  }

  async stop() {
    this.stopping = true;
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.watchdogTimer !== undefined) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
    this.metricsRequest?.destroy();
    this.metricsRequest = undefined;
    this.killChild();
    this.status = "off";
    this.started = false;
  }
}

/** `https://x/` -> `https://x`: the pairing URI repeats the base URL verbatim. */
export function trimBaseUrl(value) {
  const text = String(value).trim();
  if (text.length === 0) return undefined;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
  } catch {
    return undefined;
  }
}
