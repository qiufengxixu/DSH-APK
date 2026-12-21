/**
 * Runtime wiring: config -> data files -> auth -> SSE hub -> service -> HTTP
 * listener. Kept separate from index.mjs so tests can drive the whole stack
 * with a FakeBridge and an ephemeral port.
 */
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { DeviceStore } from "../auth/devices.mjs";
import { PairingManager } from "../auth/pairing.mjs";
import { createPairingCode } from "../auth/tokens.mjs";
import { lanUrls, pairingEndpoints, pairingUri, writePairingArtifacts } from "../pairing/files.mjs";
import { renderPairingPage } from "../pairing/page.mjs";
import { qrSvg } from "../pairing/qr.mjs";
import { ensureDir } from "../state/atomic.mjs";
import {
  createLogger,
  normalizeConfig,
  PROTOCOL_VERSION,
  readPluginVersion
} from "../state/config.mjs";
import { loadHostState } from "../state/host.mjs";
import { PLUGIN_ROOT, pluginDataPaths, pluginDataPathsIn, resolveDshHome } from "../state/paths.mjs";
import { createPanelProxy } from "./panel.mjs";
import { createLinkInspector } from "./link.mjs";
import { createAccountProbe } from "./account.mjs";
import { createRestartController, planReboot, planShutdown } from "./restart.mjs";
import { createRemoteServer } from "./server.mjs";
import { ApiError } from "./errors.mjs";
import { RemoteService } from "./service.mjs";
import { EventHub } from "./sse.mjs";
import { PublicTunnel } from "./tunnel.mjs";
import { loadOrCreateHostKey } from "../crypto/host-key.mjs";
import { PairingRequestStore } from "../auth/pair-requests.mjs";
import { E2ESessions } from "./e2e.mjs";
import { createPluginUpdater } from "../update/updater.mjs";

/** How often the pairing code is checked for expiry (it rotates itself). */
const PAIRING_REFRESH_MS = 15000;

/** Cap on a settings-page POST body (rename is a few dozen bytes). */
const SETTINGS_BODY_LIMIT = 8 * 1024;

/**
 * Read a small JSON body from a Node request. Used by the same-origin settings
 * routes registered on DSH's web server.
 * @param {import("node:http").IncomingMessage} request
 * @returns {Promise<unknown>}
 */
function readSettingsBody(request) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > SETTINGS_BODY_LIMIT) {
        rejectBody(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.trim().length === 0) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(text));
      } catch {
        rejectBody(new Error("invalid JSON body"));
      }
    });
    request.on("error", rejectBody);
  });
}

/**
 * Build the runtime without binding a socket.
 * @param {{ctx?: object, rawConfig?: Record<string, unknown>, logger?: object,
 *   now?: () => number, interfaces?: object, bridge?: object}} [options]
 */
export async function createRemoteRuntime(options) {
  const settings = options ?? {};
  const config = normalizeConfig(settings.rawConfig);
  const logger = settings.logger ?? createLogger(settings.ctx?.logger, config.logLevel);
  const now = settings.now ?? Date.now;
  const interfaces = settings.interfaces;
  const paths = config.dataDir
    ? pluginDataPathsIn(resolve(config.dataDir))
    : pluginDataPaths(resolveDshHome(config.dshHome));

  await ensureDir(paths.dir);
  const hostState = await loadHostState(paths.host, { now, hostName: hostname(), logger });
  // 电脑端身份密钥（X25519）：写进二维码、health 和配对握手。
  const hostKey = await loadOrCreateHostKey(join(paths.dir, "host-key.json"));

  const devices = new DeviceStore({
    filePath: paths.devices,
    deviceTtlDays: config.deviceTtlDays,
    now,
    logger
  });
  await devices.load();

  const pluginVersion = (await readPluginVersion(PLUGIN_ROOT)) || "0.1.0";
  // Self-update: finds its own plugin directory from the running module
  // (import.meta.url), so custom install locations still update in place.
  const updater = settings.updater ?? createPluginUpdater({
    pluginRoot: typeof settings.pluginRoot === "string" ? settings.pluginRoot : PLUGIN_ROOT,
    dataDir: paths.dir,
    currentVersion: pluginVersion,
    repo: config.updateRepo,
    enabled: config.autoUpdate,
    logger,
    now,
    fetchImpl: settings.updateFetch
  });
  const state = {
    listening: false,
    port: config.port,
    bindAddress: config.host,
    artifacts: null,
    timer: null,
    refreshChain: Promise.resolve()
  };
  let refreshArtifactsHook = null;

  const pairing = new PairingManager({
    ttlMs: config.pairingTtlMs,
    now,
    codeFactory: createPairingCode,
    onChange: () => {
      if (refreshArtifactsHook !== null) refreshArtifactsHook();
    }
  });
  pairing.rotate();
  const pairingRequests = new PairingRequestStore({
    hostKey,
    pairing,
    now,
    logger
  });
  const e2eSessions = new E2ESessions({
    devices,
    now,
    logger
  });

  const hub = new EventHub({
    now,
    logger,
    ...(Number.isFinite(settings.pingIntervalMs) ? { pingIntervalMs: settings.pingIntervalMs } : {})
  });
  const service = new RemoteService({
    config,
    devices,
    pairing,
    hub,
    hostState,
    pluginVersion,
    protocolVersion: PROTOCOL_VERSION,
    now,
    logger
  });
  service.hostKeyProvider = () => hostKey.publicKeyText;
  service.e2eSessions = e2eSessions;
  service.updateProvider = () => updater.snapshot();

  // Optional reverse proxy to a host-local dashboard (WorkBuddy's wb-proxy by
  // default). Undefined when config.panelUrl is disabled, which also clears the
  // `panels` capability so the App does not offer a dead entry.
  const panel = config.panelUrl === undefined
    ? undefined
    : createPanelProxy({ baseUrl: config.panelUrl, logger });
  if (panel !== undefined) {
    service.panelProxy = panel;
    // Fire and forget: the app gates its "host web UI" card on this verdict, so
    // a host that runs no dashboard (plain DSH, port 8788 closed) must not wait
    // for the probe before it starts serving.
    panel.probe()
      .then((ok) => logger?.info?.("dsh-remote: host web UI at " + panel.baseUrl +
        (ok ? " is up" : " is not answering (the app will hide that card)")))
      .catch(() => undefined);
  }

  // Answers "did this phone reach me over the LAN, a direct Tailscale path or a
  // DERP relay". Needs the local tailscale CLI; without it the endpoint still
  // answers, just with the Tailscale fields empty.
  const link = settings.link ?? createLinkInspector({ tailscalePath: config.tailscalePath, logger });
  service.linkInspector = link;

  // The DeepSeek account signed in on this host (different from the panel below:
  // that one is somebody's own dashboard behind an HTTP port).
  const account = settings.account ?? createAccountProbe({ ctx: settings.ctx, logger, now });
  service.accountProbe = account;

  // "Restart DSH" from the phone. The default controller restarts this very
  // process (desktop host or CLI); tests inject a stub so they never kill
  // the test runner.
  const restart = settings.restart ?? createRestartController({ logger });
  service.restartController = restart;

  // "Shut down the computer" from the phone. Same detached helper, different
  // command; tests inject a stub so they never power off the test machine.
  const shutdown = settings.shutdown ?? createRestartController({
    plan: planShutdown({ env: process.env }),
    logger,
    label: "shutdown"
  });
  service.shutdownController = shutdown;

  // "Restart the computer" from the phone (not DSH itself). Same helper.
  const reboot = settings.reboot ?? createRestartController({
    plan: planReboot({ env: process.env }),
    logger,
    label: "reboot"
  });
  service.rebootController = reboot;

  /** Display name: the bridge knows the desktop host name; fall back to ours. */
  function hostDisplayName() {
    try {
      const descriptor = service.hostDescriptor();
      return descriptor.name || hostState.name;
    } catch {
      return hostState.name;
    }
  }

  // Optional public entry (Cloudflare quick tunnel or an externally provisioned
  // URL). It publishes `state.port`, so it must be created after `state` and
  // started only once the listener is bound.
  const tunnel = new PublicTunnel({
    mode: config.tunnel,
    publicUrl: config.publicUrl,
    port: () => state.port,
    dataDir: paths.dir,
    logger,
    autoDownload: config.cloudflaredAutoDownload
  });

  function publicUrl() {
    return tunnel.url;
  }

  function tailscaleUrl() {
    return pairingEndpoints(state.port, interfaces, publicUrl()).tailscaleUrl;
  }

  /** JSON the Settings page polls every few seconds. */
  function pairingState() {
    const snapshot = pairing.snapshot();
    const endpoints = pairingEndpoints(state.port, interfaces, publicUrl());
    const hostName = hostDisplayName();
    const uri = pairingUri({ baseUrl: endpoints.baseUrl, altUrl: endpoints.altUrl, code: snapshot.code, hostId: hostState.hostId, hostName, hostKey: hostKey.publicKeyText });
    return {
      protocol: PROTOCOL_VERSION,
      pluginVersion,
      hostId: hostState.hostId,
      hostName,
      hostKey: hostKey.publicKeyText,
      port: state.port,
      pairing: { code: snapshot.code, expiresAt: snapshot.expiresAt },
      addresses: endpoints.addresses,
      tailscaleUrl: endpoints.tailscaleUrl,
      publicUrl: endpoints.publicUrl,
      tunnel: tunnel.snapshot(),
      devices: devices.list().map((device) => ({
        deviceId: device.deviceId,
        name: device.name,
        platform: device.platform,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt
      })),
      // 待电脑确认的配对请求（设置页 / 配对页轮询后显示「允许 / 拒绝」）
      pairingRequests: pairingRequests.listPending(),
      // Plugin self-update status (checked every few hours; restart DSH to apply).
      update: updater.snapshot(),
      qrSvg: qrSvg(uri, { cellSize: 6, margin: 4, scalable: true }),
      serverTime: now()
    };
  }

  function renderPage() {
    const snapshot = pairing.snapshot();
    const endpoints = pairingEndpoints(state.port, interfaces, publicUrl());
    const hostName = hostDisplayName();
    const uri = pairingUri({
      baseUrl: endpoints.baseUrl,
      altUrl: endpoints.altUrl,
      code: snapshot.code,
      hostId: hostState.hostId,
      hostName,
      hostKey: hostKey.publicKeyText
    });
    return renderPairingPage({
      hostName,
      hostId: hostState.hostId,
      port: state.port,
      protocol: PROTOCOL_VERSION,
      pluginVersion,
      pairing: snapshot,
      qrSvg: qrSvg(uri, { cellSize: 6, margin: 4, scalable: true }),
      addresses: endpoints.addresses,
      tailscaleUrl: endpoints.tailscaleUrl,
      publicUrl: endpoints.publicUrl,
      tunnel: tunnel.snapshot(),
      devices: devices.list(),
      pairingRequests: pairingRequests.listPending(),
      now: now()
    });
  }

  const http = createRemoteServer({
    service,
    devices,
    pairing,
    hub,
    config,
    protocolVersion: PROTOCOL_VERSION,
    pluginVersion,
    renderPairingPage: () => renderPage(),
    panel,
    link,
    account,
    e2eSessions,
    pairingRequests,
    hostKey: hostKey.publicKeyText,
    attachmentsRoot: typeof settings.attachmentsRoot === "string"
      ? settings.attachmentsRoot
      : resolve(resolveDshHome(config.dshHome), "attachments", "v1", "objects"),
    // 4xx/5xx request log: the only way to explain an app-side "download failed".
    errorLog: join(paths.dir, "error.log"),
    logger,
    now,
    rateLimit: settings.rateLimit,
    pairRateLimit: settings.pairRateLimit
  });

  const runtime = {
    config,
    logger,
    paths,
    hostState,
    devices,
    pairing,
    pairingRequests,
    e2eSessions,
    hostKey,
    hub,
    service,
    http,
    pluginVersion,
    protocolVersion: PROTOCOL_VERSION,
    /** Background self-updater (start it from the plugin entry after ready). */
    updater,
    /** Extra download roots from config.allowReadPaths (see DshBridge). */
    readRoots: config.allowReadPaths,
    /** @returns {object|null} */
    get bridge() {
      return service.bridge;
    },
    /** Hand this to DshBridge's options.handlers before init(). */
    bridgeHandlers() {
      return service.bridgeHandlers();
    },
    attachBridge(bridge) {
      service.attachBridge(bridge);
    },
    get listening() {
      return state.listening;
    },
    get port() {
      return state.port;
    },
    get bindAddress() {
      return state.bindAddress;
    },
    get pairingArtifacts() {
      return state.artifacts;
    },
    /** Same data the Settings page renders (also unit-testable). */
    pairingState() {
      return pairingState();
    },
    /** Detected Tailscale endpoint; null when no supported adapter is found. */
    get tailscaleUrl() {
      return tailscaleUrl();
    },
    /** Upstream address behind /v1/panel; undefined when the proxy is disabled. */
    get panelUrl() {
      return config.panelUrl;
    },

    /** Number of paired phones currently holding an SSE connection. */
    mobileClientCount() {
      return hub.deviceCount();
    },

    /** Paired phones whose app reported the foreground in the last 90 s. */
    foregroundClientCount() {
      return service.foregroundClientCount();
    },

    /** Bind the LAN listener, write pairing artifacts, and start timers. */
    async start() {
      if (state.listening) return runtime;
      let address;
      try {
        address = await http.listen();
      } catch (error) {
        if (error?.code === "EADDRINUSE") {
          logger.error(
            "dsh remote: port " + config.port + " is already in use; change config.port in the cordis patch " +
            "(0 picks a random free port) or stop the process holding it"
          );
        } else {
          logger.error("dsh remote: cannot listen on " + config.host + ":" + config.port + ": " + (error?.message ?? error));
        }
        throw error;
      }
      state.listening = true;
      if (address !== null && typeof address === "object") {
        state.port = typeof address.port === "number" ? address.port : config.port;
        state.bindAddress = address.address ?? config.host;
      }
      hub.start();
      refreshArtifactsHook = () => {
        // Serialize rewrites: pairing.json/txt/png are four files on disk and a
        // rotation burst must not interleave them.
        state.refreshChain = state.refreshChain.then(() => runtime.refreshPairingArtifacts()).catch((error) => {
          logger.warn("dsh remote: could not refresh pairing artifacts: " + error.message);
        });
      };
      await runtime.refreshPairingArtifacts().catch((error) => {
        logger.warn("dsh remote: could not write pairing artifacts: " + error.message);
      });
      state.timer = setInterval(() => {
        try {
          pairing.ensureFresh();
        } catch (error) {
          logger.warn("dsh remote: pairing refresh failed: " + error.message);
        }
      }, PAIRING_REFRESH_MS);
      state.timer.unref?.();
      // Publish the listener on the internet when a public entry is configured.
      // Never block startup on it: a slow download or a Cloudflare hiccup must
      // not keep the LAN path offline. When the URL arrives we rewrite the QR.
      if (config.tunnel !== "none") {
        void tunnel.start().then((url) => {
          if (url !== undefined && state.listening) refreshArtifactsHook?.();
        }).catch((error) => {
          logger.warn("dsh remote: public entry failed: " + (error?.message ?? error));
        });
      }
      const endpoints = pairingEndpoints(state.port, interfaces, publicUrl());
      const displayUrl = endpoints.addresses[0]?.url ?? "http://127.0.0.1:" + state.port;
      logger.info("dsh remote: " + displayUrl + " (pair code " + pairing.snapshot().code + ")");
      return runtime;
    },

    /** Rewrite pairing.json/txt/svg/png for the current code. */
    async refreshPairingArtifacts() {
      if (!state.listening) return null;
      const snapshot = pairing.snapshot();
      const artifacts = await writePairingArtifacts({
        paths,
        hostId: hostState.hostId,
        hostName: hostDisplayName(),
        hostKey: hostKey.publicKeyText,
        protocol: PROTOCOL_VERSION,
        port: state.port,
        pairing: snapshot,
        now: now(),
        interfaces,
        publicUrl: publicUrl(),
        deviceCount: devices.size
      });
      state.artifacts = artifacts;
      return artifacts;
    },

    /** Current QR payload (also embedded in the pairing page). */
    pairingUri() {
      const snapshot = pairing.snapshot();
      const endpoints = pairingEndpoints(state.port, interfaces, publicUrl());
      return pairingUri({
        baseUrl: endpoints.baseUrl,
        altUrl: endpoints.altUrl,
        code: snapshot.code,
        hostId: hostState.hostId,
        hostName: hostDisplayName(),
        hostKey: hostKey.publicKeyText
      });
    },

    /** Public entry status (mode/URL/restarts) for the Settings page. */
    tunnelState() {
      return tunnel.snapshot();
    },

    /** Restart a stuck quick tunnel and refresh the QR with the new hostname. */
    async restartTunnel() {
      const url = await tunnel.restart();
      if (url !== undefined) refreshArtifactsHook?.();
      return tunnel.snapshot();
    },

    /** Release follow handles, close SSE sockets, stop the listener. */
    async stop() {
      if (state.timer !== null) {
        clearInterval(state.timer);
        state.timer = null;
      }
      refreshArtifactsHook = null;
      updater.stop();
      state.listening = false;
      await state.refreshChain;
      await tunnel.stop().catch((error) => logger.warn("dsh remote: stopping the public entry failed: " + (error?.message ?? error)));
      await service.dispose().catch((error) => logger.warn("dsh remote: disposing subscriptions failed: " + error.message));
      hub.stop();
      await devices.flush().catch((error) => logger.warn("dsh remote: flushing devices failed: " + error.message));
      await http.close().catch((error) => logger.warn("dsh remote: closing listener failed: " + error.message));
    }
  };

  service.tailscaleUrlProvider = () => runtime.tailscaleUrl;
  service.publicUrlProvider = () => publicUrl() ?? null;
  service.lanUrlsProvider = () => lanUrls(state.port, interfaces);
  service.tunnelProvider = () => tunnel.snapshot();

  // Settings page data: the client bundle renders the QR/code/devices from
  // this same-origin JSON route (the DSH Settings → 远程控制 section).
  const hostContext = settings.ctx;
  if (hostContext !== undefined && typeof hostContext.inject === "function") {
    try {
      hostContext.inject(["webServer"], (webCtx) => {
        try {
          webCtx.effect(() => webCtx.webServer.register({
            kind: "exact",
            path: "/dsh-remote/state",
            handler: (request, response) => {
              if (request.method !== "GET") {
                response.writeHead(405, { allow: "GET", "content-type": "application/json; charset=utf-8" });
                response.end(JSON.stringify({ error: "method-not-allowed" }));
                return;
              }
              let body;
              try {
                body = JSON.stringify(runtime.pairingState());
              } catch (error) {
                response.writeHead(500, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
                response.end(JSON.stringify({ error: "internal", message: String(error?.message ?? error) }));
                return;
              }
              response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
              response.end(body);
            }
          }), "dsh-remote: settings state route");
          // 给已配对设备改名（只存本机 devices.json，手机端看不到）。只接受
          // application/json：跨站表单（text/plain）带不上这个头，浏览器会先
          // 预检，而这里不放行跨站来源。
          webCtx.effect(() => webCtx.webServer.register({
            kind: "exact",
            path: "/dsh-remote/device",
            handler: async (request, response) => {
              const json = (status, body, extraHeaders = {}) => {
                response.writeHead(status, {
                  "content-type": "application/json; charset=utf-8",
                  "cache-control": "no-store",
                  ...extraHeaders
                });
                response.end(JSON.stringify(body));
              };
              if (request.method !== "POST") {
                json(405, { error: "method-not-allowed" }, { allow: "POST" });
                return;
              }
              const contentType = String(request.headers["content-type"] ?? "");
              if (!contentType.toLowerCase().includes("application/json")) {
                json(415, { error: "unsupported-media-type", message: "content-type must be application/json" });
                return;
              }
              let body;
              try {
                body = await readSettingsBody(request);
              } catch (error) {
                json(400, { error: "invalid-argument", message: String(error?.message ?? error) });
                return;
              }
              const deviceId = typeof body?.deviceId === "string" ? body.deviceId.trim() : "";
              const name = typeof body?.name === "string" ? body.name.trim() : "";
              if (deviceId.length === 0) {
                json(400, { error: "invalid-argument", message: "deviceId is required" });
                return;
              }
              if (name.length === 0) {
                json(400, { error: "invalid-argument", message: "name is required" });
                return;
              }
              try {
                const device = await devices.rename(deviceId, name);
                if (device === null) {
                  json(404, { error: "not-found", message: "device not found" });
                  return;
                }
                logger?.info?.("dsh-remote: renamed device " + device.deviceId + " -> " + device.name);
                json(200, { device });
              } catch (error) {
                json(500, { error: "internal", message: String(error?.message ?? error) });
              }
            }
          }), "dsh-remote: settings device rename route");
          // 全局配对弹窗轮询用的轻量接口：只返回待确认的请求，不带二维码等大字段。
          webCtx.effect(() => webCtx.webServer.register({
            kind: "exact",
            path: "/dsh-remote/pair-requests",
            handler: (request, response) => {
              if (request.method !== "GET") {
                response.writeHead(405, { allow: "GET", "content-type": "application/json; charset=utf-8" });
                response.end(JSON.stringify({ error: "method-not-allowed" }));
                return;
              }
              response.writeHead(200, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store"
              });
              response.end(JSON.stringify({ items: pairingRequests.listPending() }));
            }
          }), "dsh-remote: pairing requests route");
          // 配对二次确认：设置页里点「允许 / 拒绝」。
          for (const action of ["approve", "deny"]) {
            webCtx.effect(() => webCtx.webServer.register({
              kind: "exact",
              path: "/dsh-remote/pair/" + action,
              handler: async (request, response) => {
                const json = (status, body) => {
                  response.writeHead(status, {
                    "content-type": "application/json; charset=utf-8",
                    "cache-control": "no-store"
                  });
                  response.end(JSON.stringify(body));
                };
                if (request.method !== "POST") {
                  json(405, { error: "method-not-allowed" });
                  return;
                }
                const contentType = String(request.headers["content-type"] ?? "");
                if (!contentType.toLowerCase().includes("application/json")) {
                  json(415, { error: "unsupported-media-type" });
                  return;
                }
                let body;
                try {
                  body = await readSettingsBody(request);
                } catch (error) {
                  json(400, { error: "invalid-argument", message: String(error?.message ?? error) });
                  return;
                }
                try {
                  if (action === "approve") {
                    const result = await pairingRequests.approve(body?.requestId, devices);
                    json(200, { ok: true, deviceId: result.deviceId, device: result.device });
                  } else {
                    pairingRequests.deny(body?.requestId);
                    json(200, { ok: true });
                  }
                } catch (error) {
                  const status = error instanceof ApiError ? error.status : 500;
                  json(status, { error: error?.code ?? "internal", message: String(error?.message ?? error) });
                }
              }
            }), "dsh-remote: pairing " + action + " route");
          }
        } catch (error) {
          logger.warn("dsh remote: cannot register the settings route: " + (error?.message ?? error));
        }
      });
    } catch (error) {
      logger.warn("dsh remote: cannot register the settings state: " + (error?.message ?? error));
    }
  }

  if (settings.bridge !== undefined && settings.bridge !== null) {
    service.attachBridge(settings.bridge);
    if (typeof settings.bridge.init === "function") await settings.bridge.init();
  }

  return runtime;
}
