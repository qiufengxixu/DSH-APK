/**
 * Protocol behavior: turns bridge calls into HTTP payloads and turns bridge
 * callbacks into SSE frames. The HTTP layer stays thin; everything that knows
 * about subscriptions, history ordering, or payload validation lives here so
 * tests can drive it without a socket.
 */
import { createId } from "../auth/tokens.mjs";
import { ApiError, apiError, isProtocolCode } from "./errors.mjs";
import { checkWorkBuddy } from "./workbuddy.mjs";

const MAX_IMAGES = 12;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_TITLE_LENGTH = 200;
const DEFAULT_SESSION_LIMIT = 30;
const MAX_SESSION_LIMIT = 100;
const DEFAULT_HISTORY_MAX = 100;
const MAX_HISTORY_MAX = 500;
/**
 * Upper bound for one history / snapshot record payload (plaintext JSON bytes).
 *
 * A single "50 messages" page from DSH can be 4-6 MB after tool outputs. The
 * phone has to base64-decode, authenticate, inflate, UTF-8 decode and parse it
 * on its JS thread before the UI can move; measured there that is a ~1-1.5 s
 * freeze. Keep each frame small and let the client page for more.
 */
const RECORD_PAYLOAD_MAX_BYTES = 256 * 1024;

/** Events the phone counts as a message when it sizes a page. */
const MESSAGE_EVENT_TYPES = new Set(['user/message', 'assistant/message']);

function countMessageRecords(records) {
  let total = 0;
  for (const record of records || []) {
    const type = record && record.event && record.event.type;
    if (MESSAGE_EVENT_TYPES.has(type)) total += 1;
  }
  return total;
}

function recordEventSeq(record) {
  const seq = record && record.event && record.event.seq;
  return Number.isInteger(seq) ? seq : undefined;
}

function recordBytes(record) {
  try {
    return Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
  } catch {
    return 0;
  }
}

/**
 * Keep the newest records that fit in `maxBytes` (always at least one).
 * Records are sliced from the front, so callers must mark `hasMore` when trimmed.
 */
export function fitNewestRecords(records, maxBytes = RECORD_PAYLOAD_MAX_BYTES) {
  if (!Array.isArray(records) || records.length === 0) return { records: [], trimmed: false };
  let total = 0;
  let start = records.length;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const bytes = recordBytes(records[index]);
    // Always keep the newest record even when it alone exceeds the budget.
    if (total + bytes > maxBytes && start < records.length) break;
    total += bytes;
    start = index;
  }
  return {
    records: start === 0 ? records : records.slice(start),
    trimmed: start > 0
  };
}

function oldestSeq(records) {
  let oldest;
  for (const record of records) {
    const seq = recordEventSeq(record);
    if (seq === undefined) continue;
    if (oldest === undefined || seq < oldest) oldest = seq;
  }
  return oldest;
}

/** Merge record lists, newest wins, oldest first, no duplicates. */
function mergeRecordLists(older, newer) {
  const bySeq = new Map();
  let anonymous = 0;
  for (const record of [...older, ...newer]) {
    const seq = recordEventSeq(record);
    if (seq === undefined) {
      anonymous += 1;
      bySeq.set('x' + anonymous, record);
      continue;
    }
    bySeq.set(String(seq), record);
  }
  const merged = [...bySeq.values()];
  merged.sort((a, b) => {
    const left = recordEventSeq(a);
    const right = recordEventSeq(b);
    if (left === undefined || right === undefined) return 0;
    return left - right;
  });
  return merged;
}
const MAX_CURSOR_LENGTH = 2048;
/** Successful prompt responses are remembered this long for requestId idempotency. */
const REQUEST_ID_TTL_MS = 10 * 60 * 1000;
const REQUEST_ID_MAX = 500;
/**
 * How long an app presence report stays credible. The app re-reports every 30 s
 * while it is on screen, so a locked or killed app falls back to the desktop
 * within this window instead of holding prompts nobody can see.
 */
const PRESENCE_TTL_MS = 90 * 1000;

const DEFAULT_CAPABILITIES = Object.freeze({
  assistantStream: true,
  approvals: true,
  models: true,
  problemQuestions: false,
  attachments: false,
  images: true,
  /** GET /v1/link: whether a Tailscale request arrived directly or via DERP. */
  link: false,
  /** GET /v1/account: the DeepSeek account signed in on this host. */
  account: false,
  /** POST /v1/host/restart: the phone can ask this host to restart DSH. */
  restart: false,
  /** POST /v1/host/shutdown: the phone can ask this computer to power off. */
  shutdown: false,
  /** POST /v1/host/reboot: the phone can ask this computer to restart. */
  reboot: false,
  /** POST /v1/workbuddy/check: host-side WorkBuddy gateway check. */
  workbuddy: false,
  /** 端到端加密：REST/SSE 走 /v1/e2e + 握手（插件 0.3.42+）。 */
  e2e: true,
  /** 配对需要电脑端二次确认（插件 0.3.42+）。 */
  pairingConfirm: true
});

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value, maxLength) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return maxLength === undefined ? trimmed : trimmed.slice(0, maxLength);
}

function asNonNegativeInt(value) {
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number < 0) return undefined;
  return Math.floor(number);
}

function normalizeOutcome(value) {
  const text = asString(value) ?? "";
  // DSH says "allowed-once"; the protocol only has allowed | rejected.
  if (text === "allowed" || text === "allowed-once" || text === "allow") return "allowed";
  return "rejected";
}

function queryValue(query, name) {
  if (query === null || query === undefined) return undefined;
  if (typeof query.get === "function") {
    const value = query.get(name);
    return value === null ? undefined : value;
  }
  return query[name];
}

function clampInt(value, fallback, min, max) {
  const parsed = asNonNegativeInt(value);
  if (parsed === undefined) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function requireString(value, field, maxLength) {
  const text = asString(value, maxLength);
  if (text === undefined) throw apiError("invalid-argument", field + " must be a non-empty string");
  return text;
}

/** DSH throws plain Errors for unknown sessions; normalize them at the boundary. */
const MISSING_SESSION_PATTERN = /not found|not attached|not visible|no such session|unknown session/i;

/** DSH rejects a provider/model outside its catalog with a plain Error. */
const INVALID_MODEL_SELECTION_PATTERN = /select an available model|available model/i;

/** DSH validates the client-provided time zone with a plain Error. */
const INVALID_CLIENT_TIMEZONE_PATTERN = /clientTimeZone must be UTC or a valid IANA/i;

function mapBridgeError(error, what) {
  if (error instanceof ApiError) return error;
  const message = typeof error?.message === "string" && error.message.length > 0 ? error.message : "bridge call failed";
  if (isProtocolCode(error?.code)) return apiError(error.code, message);
  // Only session-scoped messages qualify; "model/provider foo not found" stays internal.
  if (/session/i.test(message) && MISSING_SESSION_PATTERN.test(message)) return apiError("session-not-found", message);
  return apiError("internal", what + " failed: " + message);
}

function estimateBase64Bytes(data) {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

function normalizeContentBlock(block, index, counters) {
  if (!isRecord(block)) throw apiError("invalid-argument", "content[" + index + "] must be an object");
  const type = requireString(block.type, "content[" + index + "].type", 32);
  if (type === "text") {
    if (typeof block.text !== "string") throw apiError("invalid-argument", "content[" + index + "].text must be a string");
    return { type: "text", text: block.text };
  }
  if (type === "image") {
    counters.images += 1;
    if (counters.images > MAX_IMAGES) throw apiError("invalid-argument", "at most " + MAX_IMAGES + " images per prompt");
    const mediaType = requireString(block.mediaType, "content[" + index + "].mediaType", 64);
    if (!/^image\//i.test(mediaType)) throw apiError("invalid-argument", "content[" + index + "].mediaType must be an image/* MIME type");
    if (typeof block.data !== "string" || block.data.length === 0) throw apiError("invalid-argument", "content[" + index + "].data must be a base64 string");
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(block.data)) throw apiError("invalid-argument", "content[" + index + "].data is not valid base64");
    const bytes = estimateBase64Bytes(block.data);
    if (bytes > MAX_IMAGE_BYTES) {
      throw apiError("invalid-argument", "content[" + index + "] exceeds the " + Math.round(MAX_IMAGE_BYTES / 1048576) + " MB image limit");
    }
    counters.imageBytes += bytes;
    if (counters.imageBytes > MAX_TOTAL_IMAGE_BYTES) {
      throw apiError("invalid-argument", "images in one prompt exceed " + Math.round(MAX_TOTAL_IMAGE_BYTES / 1048576) + " MB in total");
    }
    const image = { type: "image", mediaType, data: block.data };
    if (typeof block.name === "string" && block.name.length > 0) image.name = block.name.slice(0, 200);
    return image;
  }
  throw apiError("invalid-argument", "content[" + index + "].type " + JSON.stringify(block.type) + " is not supported");
}

function sequenceOf(record) {
  const seq = record?.event?.seq ?? record?.seq;
  return typeof seq === "number" && Number.isFinite(seq) ? seq : Number.MAX_SAFE_INTEGER;
}

function normalizeOpenOptions(body) {
  const options = {};
  if (!isRecord(body)) return options;
  if (body.maxMessages !== undefined) {
    if (asNonNegativeInt(body.maxMessages) === undefined) throw apiError("invalid-argument", "maxMessages must be a non-negative integer");
    options.maxMessages = asNonNegativeInt(body.maxMessages);
  }
  if (body.assistantStream !== undefined) options.assistantStream = Boolean(body.assistantStream);
  if (body.turnWindow !== undefined) {
    if (!isRecord(body.turnWindow)) throw apiError("invalid-argument", "turnWindow must be an object");
    const turnWindow = {};
    for (const field of ["minMessages", "minTurns"]) {
      if (body.turnWindow[field] === undefined) continue;
      const parsed = asNonNegativeInt(body.turnWindow[field]);
      if (parsed === undefined) throw apiError("invalid-argument", "turnWindow." + field + " must be a non-negative integer");
      turnWindow[field] = parsed;
    }
    if (Object.keys(turnWindow).length > 0) options.turnWindow = turnWindow;
  }
  return options;
}

/**
 * One remote session surface: routes call these methods, bridge callbacks call
 * the hub through them.
 */
export class RemoteService {
  /**
   * @param {{config: object, devices: import("../auth/devices.mjs").DeviceStore,
   *   pairing: import("../auth/pairing.mjs").PairingManager,
   *   hub: import("./sse.mjs").EventHub, hostState: {hostId: string, name: string},
   *   pluginVersion: string, protocolVersion: number, now?: () => number,
   *   logger?: {debug?: Function, info?: Function, warn?: Function, error?: Function}}} options
   */
  constructor(options) {
    this.config = options.config;
    this.devices = options.devices;
    this.pairing = options.pairing;
    this.hub = options.hub;
    this.hostState = options.hostState;
    this.pluginVersion = options.pluginVersion;
    this.protocolVersion = options.protocolVersion;
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
    // How many recent records the opening snapshot carries. Older turns are
    // paged with GET /history, so a huge log never blocks the first paint.
    const requested = Number(this.config?.snapshotMessages);
    this.snapshotRecordLimit = Number.isInteger(requested) && requested >= 5 ? Math.min(requested, 500) : 100;
    // Messages the opening snapshot is filled up to from local history.
    //
    // Off by default: the phone tops the first screen up itself in four small
    // requests (0.3.99), which survives a bad link far better than one
    // multi-megabyte frame. Set config.snapshotFillMessages to fill host-side.
    const fillRequested = Number(this.config?.snapshotFillMessages);
    this.snapshotFillMessages = Number.isInteger(fillRequested) && fillRequested > 0
      ? Math.min(fillRequested, 500)
      : 0;
    /** @type {object|null} */
    this.bridge = null;
    /** @type {Map<string, object>} subscriptionId -> record */
    this.subscriptions = new Map();
    /** @type {Map<string, object>} deviceId|sessionId -> record */
    this.subscriptionsBySession = new Map();
    /** @type {Map<string, object>} approvalId -> Approval (mirror of bridge state) */
    this.pendingApprovals = new Map();
    this.pendingQuestions = new Map();
    /** @type {Map<string, {at:number, settled:boolean, response:object|null, promise:Promise<object>|null}>}
     * sessionId|requestId -> accepted prompt, so a retry never enqueues twice. */
    this.promptRequests = new Map();
    this.messageOperations = new Map();
    /** @type {Map<string, {running:boolean, active:boolean}>} last known session status */
    this.sessionStates = new Map();
    /** @type {Map<string, {foreground:boolean, at:number}>} deviceId -> app presence */
    this.presence = new Map();
    /** @type {object|undefined} host restart controller (plugin 0.3.38+) */
    this.restartController = undefined;
    /** @type {object|undefined} computer shutdown controller (plugin 0.3.39+) */
    this.shutdownController = undefined;
    /** @type {object|undefined} computer reboot controller (plugin 0.3.40+) */
    this.rebootController = undefined;
  }

  /** @param {object} bridge */
  attachBridge(bridge) {
    this.bridge = bridge;
  }

  /** Host identity and capability advertisement, normalized across bridge versions. */
  hostDescriptor() {
    let raw = null;
    try {
      raw = typeof this.bridge?.hostInfo === "function" ? this.bridge.hostInfo() : null;
    } catch (error) {
      this.logger?.warn?.("dsh-remote: bridge.hostInfo failed: " + error.message);
    }
    const capabilities = isRecord(raw) && isRecord(raw.capabilities) ? raw.capabilities : {};
    // The panel proxy is ours, not the bridge's: advertise it only when a target
    // is configured *and* something answers there. A plain DSH install has no
    // wb-proxy on 8788, and offering a dead entry is worse than hiding it.
    const panelUrl = typeof this.config?.panelUrl === "string" ? this.config.panelUrl : "";
    const panelReachable = this.panelProxy === undefined || this.panelProxy.reachable() !== false;
    // Stricter than `panels`: unknown is not enough. A plain DSH host must not
    // get a WorkBuddy card just because the default 8788 is configured; once a
    // dashboard has answered, the card stays even after it is stopped.
    const panelVerified = this.panelProxy === undefined
      ? panelUrl.length > 0
      : this.panelProxy.reachable() === true || this.panelProxy.everReached?.() === true;
    return {
      hostId: asString(isRecord(raw) ? raw.hostId : undefined) ?? this.hostState.hostId,
      name: asString(isRecord(raw) ? raw.name : undefined) ?? this.hostState.name,
      platform: asString(isRecord(raw) ? raw.platform : undefined) ?? process.platform,
      dshVersion: asString(isRecord(raw) ? raw.dshVersion : undefined) ?? "unknown",
      defaultCwd: asString(isRecord(raw) ? raw.defaultCwd : undefined) ?? process.cwd(),
      compatibility: isRecord(raw) && isRecord(raw.compatibility) ? raw.compatibility : null,
      capabilities: { ...DEFAULT_CAPABILITIES, ...capabilities,
        panels: panelUrl.length > 0 && panelReachable,
        link: this.linkInspector !== undefined,
        account: this.accountProbe?.available() === true,
        restart: this.restartController?.available() === true,
        shutdown: this.shutdownController?.available() === true,
        reboot: this.rebootController?.available() === true,
        // The check stays advertised even while wb-proxy is down: that is
        // exactly when the app needs to show "需要连接电脑" instead of hiding
        // the whole card. `panelVerified` keeps a plain DSH host from getting
        // the card just because the default panelUrl is configured.
        workbuddy: panelUrl.length > 0 && panelVerified }
    };
  }

  /** GET /v1/health body. */
  healthPayload() {
    const host = this.hostDescriptor();
    return {
      ok: true,
      name: "dsh-remote",
      protocol: this.protocolVersion,
      pluginVersion: this.pluginVersion,
      dshVersion: host.dshVersion,
      hostId: host.hostId,
      hostKey: typeof this.hostKeyProvider === "function" ? this.hostKeyProvider() : null,
      pairingRequired: this.devices.pairingRequired,
      tailscaleUrl: typeof this.tailscaleUrlProvider === "function" ? this.tailscaleUrlProvider() : null,
      publicUrl: typeof this.publicUrlProvider === "function" ? this.publicUrlProvider() : null,
      tunnel: typeof this.tunnelProvider === "function" ? this.tunnelProvider() : null,
      compatibility: host.compatibility,
      /** Self-update status; null on older plugins. */
      update: typeof this.updateProvider === "function" ? this.updateProvider() : null,
      time: this.now()
    };
  }

  /** Host block returned inside the pairing response. */
  pairingHostPayload() {
    const host = this.hostDescriptor();
    return {
      id: host.hostId,
      name: host.name,
      platform: host.platform,
      dshVersion: host.dshVersion,
      pluginVersion: this.pluginVersion,
      tailscaleUrl: typeof this.tailscaleUrlProvider === "function" ? this.tailscaleUrlProvider() : null,
      publicUrl: typeof this.publicUrlProvider === "function" ? this.publicUrlProvider() : null,
      lanUrls: typeof this.lanUrlsProvider === "function" ? this.lanUrlsProvider() : []
    };
  }

  /**
   * POST /v1/workbuddy/check. The panel password comes from the app for this
   * request only; it is never persisted, logged, or echoed back.
   *
   * @param {{password?: unknown}} body
   */
  async workbuddyCheck(body) {
    const panelUrl = typeof this.config?.panelUrl === "string" ? this.config.panelUrl : "";
    if (panelUrl.length === 0) {
      throw apiError("feature-unavailable", "WorkBuddy panel is not configured");
    }
    const password = typeof body?.password === "string" ? body.password : "";
    return checkWorkBuddy({ baseUrl: panelUrl, password, now: this.now });
  }

  /**
   * POST /v1/host/restart. Spawns the detached helper and returns immediately;
   * the helper stops and restarts DSH a moment later (after the response has
   * been written). Repeated taps while a restart is pending do not spawn a
   * second helper.
   */
  restartHost() {
    const controller = this.restartController;
    if (controller === undefined || controller.available() !== true) {
      throw apiError("feature-unavailable", "这台电脑的插件不支持重启 DSH，请更新插件后重试。");
    }
    const result = controller.request();
    if (result?.ok === true) {
      this.logger?.info?.("dsh-remote: host restart requested from the app");
    } else {
      this.logger?.warn?.("dsh-remote: host restart request failed: " + (result?.error ?? "unknown"));
    }
    return result ?? { ok: false };
  }

  /**
   * POST /v1/host/shutdown. Requires `{ confirm: true }`; the helper waits for
   * the response to flush and then runs the platform shutdown command.
   */
  shutdownHost(body) {
    const controller = this.shutdownController;
    if (controller === undefined || controller.available() !== true) {
      throw apiError("feature-unavailable", "这台电脑的插件不支持从 App 关机。");
    }
    if (body?.confirm !== true) {
      throw apiError("invalid-argument", "shutdown requires confirm: true");
    }
    const result = controller.request();
    if (result?.ok === true) {
      this.logger?.info?.("dsh-remote: computer shutdown requested from the app");
    } else {
      this.logger?.warn?.("dsh-remote: shutdown request failed: " + (result?.error ?? "unknown"));
    }
    return result ?? { ok: false };
  }

  /**
   * POST /v1/host/reboot. Requires `{ confirm: true }`; the helper waits for
   * the response to flush and then runs the platform restart command.
   */
  rebootHost(body) {
    const controller = this.rebootController;
    if (controller === undefined || controller.available() !== true) {
      throw apiError("feature-unavailable", "这台电脑的插件不支持从 App 重启电脑。");
    }
    if (body?.confirm !== true) {
      throw apiError("invalid-argument", "reboot requires confirm: true");
    }
    const result = controller.request();
    if (result?.ok === true) {
      this.logger?.info?.("dsh-remote: computer reboot requested from the app");
    } else {
      this.logger?.warn?.("dsh-remote: reboot request failed: " + (result?.error ?? "unknown"));
    }
    return result ?? { ok: false };
  }

  /** GET /v1/host body. */
  hostPayload(deviceId) {
    const host = this.hostDescriptor();
    return {
      hostId: host.hostId,
      name: host.name,
      platform: host.platform,
      dshVersion: host.dshVersion,
      pluginVersion: this.pluginVersion,
      protocol: this.protocolVersion,
      capabilities: host.capabilities,
      hostKey: typeof this.hostKeyProvider === "function" ? this.hostKeyProvider() : null,
      defaultCwd: host.defaultCwd,
      tailscaleUrl: typeof this.tailscaleUrlProvider === "function" ? this.tailscaleUrlProvider() : null,
      publicUrl: typeof this.publicUrlProvider === "function" ? this.publicUrlProvider() : null,
      compatibility: host.compatibility,
      /** Self-update status; null on older plugins. */
      update: typeof this.updateProvider === "function" ? this.updateProvider() : null,
      // Only answered to an authenticated device: a LAN address is a private
      // detail, and this response also travels through public tunnels.
      lanUrls: typeof this.lanUrlsProvider === "function" ? this.lanUrlsProvider() : [],
      devices: this.devicesPayload(deviceId)
    };
  }

  devicesPayload(currentDeviceId) {
    return this.devices.list().map((device) => ({
      deviceId: device.deviceId,
      name: device.name,
      platform: device.platform,
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      current: device.deviceId === currentDeviceId
    }));
  }

  /**
   * Record whether the paired app is showing itself right now.
   *
   * The bridge only takes a prompt away from the desktop for a foreground app:
   * DSH's client closes its card only when it answers itself, so opening a card
   * next to a phone answer would leave it behind.
   */
  setPresence(deviceId, body) {
    const foreground = body?.foreground === true;
    this.presence.set(deviceId, { foreground, at: this.now() });
    return { ok: true, foreground };
  }

  /** Paired phones whose app reported the foreground recently. */
  foregroundClientCount() {
    const cutoff = this.now() - PRESENCE_TTL_MS;
    let count = 0;
    for (const [deviceId, record] of this.presence) {
      if (record.at < cutoff) {
        this.presence.delete(deviceId);
        continue;
      }
      if (record.foreground) count += 1;
    }
    return count;
  }

  async listSessions(query) {
    const limit = clampInt(queryValue(query, "limit"), DEFAULT_SESSION_LIMIT, 1, MAX_SESSION_LIMIT);
    const cursor = asString(queryValue(query, "cursor"), MAX_CURSOR_LENGTH) ?? null;
    const result = await this.#call(() => this.bridge.listSessions({ limit, cursor }), "list sessions");
    const items = Array.isArray(result?.items) ? result.items.filter((row) => isRecord(row) && typeof row.sessionId === "string") : [];
    for (const row of items) {
      this.sessionStates.set(row.sessionId, {
        running: row.running === true,
        active: typeof row.active === "boolean" ? row.active : row.agentAvailable !== false
      });
    }
    const nextCursor = asString(result?.nextCursor, MAX_CURSOR_LENGTH) ?? null;
    const workspaces = Array.isArray(result?.workspaces)
      ? result.workspaces.filter((workspace) => isRecord(workspace) && typeof workspace.id === "string" && typeof workspace.path === "string")
        .map(({ id, title, path }) => ({ id, title: typeof title === "string" ? title : undefined, path }))
      : undefined;
    return { items, nextCursor, ...(workspaces ? { workspaces } : {}) };
  }

  async createSession(body) {
    const options = {};
    if (body?.workspaceId !== undefined && body?.cwd !== undefined) throw apiError('invalid-argument', 'Specify workspaceId or cwd, not both');
    if (body?.workspaceId !== undefined) options.workspaceId = requireString(body.workspaceId, 'workspaceId', 200);
    if (body?.cwd !== undefined) options.cwd = requireString(body.cwd, "cwd", 1024);
    if (body?.agentPreset !== undefined) options.agentPreset = requireString(body.agentPreset, "agentPreset", 120);
    const result = await this.#call(() => this.bridge.createSession(options), "create session");
    const sessionId = asString(result?.sessionId);
    if (sessionId === undefined) throw apiError("internal", "bridge.createSession did not return a sessionId");
    return { sessionId, agentPreset: asString(result?.agentPreset) ?? options.agentPreset ?? null };
  }

  async getSession(sessionId) {
    const id = requireString(sessionId, "sessionId", 200);
    const result = await this.#call(() => this.bridge.getSession(id), "get session");
    if (!isRecord(result)) throw apiError("internal", "bridge.getSession returned no session");
    if (isRecord(result.state)) {
      const previous = this.sessionStates.get(id);
      this.sessionStates.set(id, {
        running: result.state.running === true,
        active: typeof result.state.active === "boolean" ? result.state.active : previous?.active ?? true
      });
    }
    return { ...result, sessionId: asString(result.sessionId) ?? id };
  }

  async forkSession(sessionId, body) {
    const id = requireString(sessionId, 'sessionId', 200);
    if (!Number.isSafeInteger(body?.atSeq) || body.atSeq < 0) throw apiError('invalid-argument', 'atSeq must be a non-negative safe integer');
    const requestId = requireString(body?.requestId, 'requestId', 200);
    const key = JSON.stringify([id, body.atSeq, requestId]);
    for (const [cachedKey, entry] of this.messageOperations) if (entry.at < this.now() - REQUEST_ID_TTL_MS) this.messageOperations.delete(cachedKey);
    if (this.messageOperations.has(key)) return this.messageOperations.get(key).promise;
    if (this.messageOperations.size >= REQUEST_ID_MAX) throw apiError('rate-limited', 'Too many pending message actions');
    const method = 'forkSession';
    if (typeof this.bridge?.[method] !== 'function') throw apiError('feature-unavailable', '请更新电脑端 DSH Remote 插件后使用消息分支。');
    const options = { atSeq: body.atSeq, requestId };
    const promise = this.#call(() => this.bridge[method](id, options), 'fork session').then(result => {
      if (typeof result?.sessionId !== 'string' || !result.sessionId) throw apiError('internal', 'Host did not return a branch sessionId');
      return { sessionId: result.sessionId };
    });
    this.messageOperations.set(key, { at: this.now(), promise });
    promise.catch(() => this.messageOperations.delete(key));
    return promise;
  }

  async messageFeedback(sessionId, body) {
    const id = requireString(sessionId, 'sessionId', 200);
    if (typeof this.bridge?.messageFeedback !== 'function') throw apiError('feature-unavailable', '请更新电脑端插件后使用消息反馈。');
    let options;
    if (body !== undefined) {
      if (body.rating !== null && body.rating !== 'positive' && body.rating !== 'negative') throw apiError('invalid-argument', 'Invalid feedback rating');
      if (body.ifVersion !== null && (typeof body.ifVersion !== 'string' || !body.ifVersion)) throw apiError('invalid-argument', 'ifVersion is required');
      options = { messageId: requireString(body.messageId, 'messageId', 200), rating: body.rating, ifVersion: body.ifVersion };
    }
    return this.#call(() => this.bridge.messageFeedback(id, options), 'message feedback');
  }

  async history(sessionId, query) {
    const id = requireString(sessionId, "sessionId", 200);
    const beforeSeq = asNonNegativeInt(queryValue(query, "beforeSeq"));
    // One page is one round trip the user waits for, so cap it at the same
    // window the opening snapshot uses (default 30) unless asked for less.
    const requested = clampInt(queryValue(query, "maxMessages"), DEFAULT_HISTORY_MAX, 1, MAX_HISTORY_MAX);
    const maxMessages = Math.min(requested, MAX_HISTORY_MAX);
    const options = { maxMessages };
    if (beforeSeq !== undefined) options.beforeSeq = beforeSeq;
    const result = await this.#call(() => this.bridge.history(id, options), "session history");
    const sorted = Array.isArray(result?.records) ? [...result.records].sort((left, right) => sequenceOf(left) - sequenceOf(right)) : [];
    const fitted = fitNewestRecords(sorted);
    const records = fitted.records;
    const originalCursor = typeof result?.cursor === "number" && Number.isFinite(result.cursor) ? result.cursor : null;
    const cursor = fitted.trimmed
      ? oldestSeq(records) ?? originalCursor
      : originalCursor;
    return {
      records,
      cursor,
      hasMore: Boolean(result?.hasMore) || fitted.trimmed
    };
  }

  async changes(sessionId, seqValue, indexValue) {
    const id = requireString(sessionId, 'sessionId', 200);
    const seq = Number(seqValue), index = indexValue === undefined ? undefined : Number(indexValue);
    if (!Number.isSafeInteger(seq) || seq < 0 || (index !== undefined && (!Number.isSafeInteger(index) || index < 0))) {
      throw apiError('invalid-argument', 'Invalid change sequence or file index');
    }
    return this.#call(() => this.bridge.changes(id, seq, index), 'workspace changes');
  }

  async readFile(sessionId, query) {
    const id = requireString(sessionId, 'sessionId', 200);
    const rawPath = queryValue(query, 'path');
    if (typeof rawPath === 'string' && rawPath.length > 4096) throw apiError('invalid-argument', 'File path is too long');
    const path = requireString(rawPath, 'path', 4096);
    if (path.includes('\0')) throw apiError('invalid-argument', 'Invalid file path');
    const format = queryValue(query, 'format') === 'text' ? 'text' : 'bytes';
    try {
      return await this.#call(() => this.bridge.readFile(id, path, format), 'workspace file');
    } catch (error) {
      // DSH's own workspace reader refuses big files; streaming from disk (inside
      // the session cwd only) is the one way to hand a 100 MB+ artefact to the
      // phone. Text previews never take this path.
      const message = String(error?.message ?? '');
      if (format !== 'bytes' || !/too-large|exceeds|上限|无法预览/.test(message)) throw error;
      return await this.#call(() => this.bridge.openFileStream(id, path), 'workspace file stream');
    }
  }

  async open(deviceId, sessionId, body) {
    const id = requireString(sessionId, "sessionId", 200);
    const options = normalizeOpenOptions(body);
    // DSH's follow iterator fails asynchronously, which would make this route
    // answer 200 and only later emit an error frame. Probe first so an unknown
    // session is the documented 404 session-not-found.
    await this.#assertSessionExists(id, "open session");
    const subscriptionId = createId("sub_");
    const record = {
      subscriptionId,
      sessionId: id,
      deviceId,
      key: deviceId + "|" + id,
      handle: null,
      closed: false,
      snapshotDelivered: false,
      snapshotWritten: false,
      lastSnapshot: null,
      lastSnapshotKey: null
    };
    const result = await this.#call(
      () => this.bridge.openFollow(id, options, (kind, payload) => this.#onFollowFrame(record, kind, payload)),
      "open session"
    );
    record.handle = result?.subscription ?? null;
    if (!record.snapshotDelivered && isRecord(result?.opening)) this.#sendSnapshot(record, result.opening);
    const previous = this.subscriptionsBySession.get(record.key);
    this.subscriptions.set(subscriptionId, record);
    this.subscriptionsBySession.set(record.key, record);
    if (previous !== undefined && previous !== record) await this.#closeSubscription(previous, "replaced");
    return { subscriptionId, sessionId: id };
  }

  async close(deviceId, sessionId) {
    const id = requireString(sessionId, "sessionId", 200);
    const record = this.subscriptionsBySession.get(deviceId + "|" + id);
    if (record !== undefined) await this.#closeSubscription(record, "closed");
    return { closed: true };
  }

  /** Prompts waiting behind the running turn. */
  async queue(sessionId) {
    const id = requireString(sessionId, 'sessionId', 200);
    return { queue: this.bridge.queueSnapshot(id) };
  }

  /** Steer a queued prompt into the running turn, edit its text, or drop it. */
  async updateQueue(sessionId, body) {
    const id = requireString(sessionId, 'sessionId', 200);
    if (!isRecord(body)) throw apiError('invalid-argument', 'request body must be a JSON object');
    const itemId = requireString(body.itemId, 'itemId', 200);
    const action =
      body.action === 'steer' || body.action === 'remove' || body.action === 'edit' ? body.action : null;
    if (action === null) throw apiError('invalid-argument', 'action must be "steer", "remove" or "edit"');
    if (action === 'edit') {
      // DSH replaces the whole content with text-only parts, so an edit drops any
      // image attachment the queued message carried; the app warns about that.
      const text = requireString(body.text, 'text', 8000).trim();
      if (text.length === 0) throw apiError('invalid-argument', 'text must not be empty');
      return this.#call(() => this.bridge.updateQueue(id, itemId, action, text), 'queue update');
    }
    return this.#call(() => this.bridge.updateQueue(id, itemId, action), 'queue update');
  }

  /** Slash commands this host offers for the session (name + description). */
  async commands(sessionId) {
    const id = requireString(sessionId, 'sessionId', 200);
    const rows = await this.#call(() => this.bridge.commandCatalog(id), 'command catalog');
    return { items: Array.isArray(rows) ? rows : [] };
  }

  /**
   * Execute one slash line. `matched: false` means DSH itself refused the line
   * as syntax or unknown name — the client must not fall back to a prompt.
   */
  async runCommand(sessionId, body) {
    const id = requireString(sessionId, 'sessionId', 200);
    if (!isRecord(body)) throw apiError('invalid-argument', 'request body must be a JSON object');
    const line = requireString(body.line, 'line', 4000).trim();
    if (!line.startsWith('/')) throw apiError('invalid-argument', 'line must start with "/"');
    if (line.length < 2) throw apiError('invalid-argument', 'line must name a command');
    return this.#call(() => this.bridge.runCommand(id, line), 'run command');
  }

  async prompt(sessionId, body) {
    const id = requireString(sessionId, "sessionId", 200);
    if (!isRecord(body)) throw apiError("invalid-argument", "request body must be a JSON object");
    const requestId = body.requestId === undefined ? undefined : requireString(body.requestId, "requestId", 200);
    const mode = body.mode === undefined ? "queue" : requireString(body.mode, "mode", 32);
    if (mode !== "queue" && mode !== "steer") throw apiError("invalid-argument", "mode must be \"queue\" or \"steer\"");
    if (!Array.isArray(body.content) || body.content.length === 0) throw apiError("invalid-argument", "content must be a non-empty array");
    if (body.content.length > 64) throw apiError("invalid-argument", "content must contain at most 64 blocks");
    const counters = { images: 0, imageBytes: 0 };
    const content = body.content.map((block, index) => normalizeContentBlock(block, index, counters));
    const payload = { mode, content };
    if (requestId !== undefined) payload.requestId = requestId;
    if (body.clientTimeZone !== undefined) payload.clientTimeZone = requireString(body.clientTimeZone, "clientTimeZone", 100);

    const key = requestId === undefined ? null : id + "|" + requestId;
    if (key !== null) {
      const known = this.#recallPrompt(key);
      if (known !== null) return known;
    }
    const operation = (async () => {
      let result;
      try {
        result = await this.#call(() => this.bridge.prompt(id, payload), "send prompt");
      } catch (error) {
        // DSH: "clientTimeZone must be UTC or a valid IANA Area/Location name"
        // is a client argument problem, not a server failure.
        if (error instanceof ApiError && error.code === "internal" && INVALID_CLIENT_TIMEZONE_PATTERN.test(error.message)) {
          throw apiError("invalid-argument", error.message);
        }
        throw error;
      }
      const accepted = result?.accepted !== false;
      return requestId === undefined ? { accepted } : { accepted, requestId };
    })();
    if (key === null) return operation;
    const entry = { at: this.now(), settled: false, response: null, promise: null };
    this.promptRequests.set(key, entry);
    entry.promise = operation.then(
      (response) => {
        entry.settled = true;
        entry.response = response;
        return response;
      },
      (error) => {
        // A failed attempt is not replayable: let the client retry for real.
        this.promptRequests.delete(key);
        throw error;
      }
    );
    this.#prunePromptRequests();
    return entry.promise;
  }

  async cancel(sessionId) {
    const id = requireString(sessionId, "sessionId", 200);
    const result = await this.#call(() => this.bridge.cancel(id), "cancel session");
    return { accepted: result?.accepted !== false };
  }

  async rename(sessionId, body) {
    const id = requireString(sessionId, "sessionId", 200);
    const title = requireString(body?.title, "title", MAX_TITLE_LENGTH);
    const result = await this.#call(() => this.bridge.rename(id, title), "rename session");
    return { title: asString(result?.title) ?? title, seq: asNonNegativeInt(result?.seq) ?? null };
  }

  /**
   * Archive one conversation, the phone's only way to clear a draft it created.
   *
   * DSH treats this as "hide from grouping surfaces", not as deletion, and the
   * desktop keeps an archive list for restoring it — so the reply only reports
   * that the row is gone from both lists.
   */
  async archive(sessionId) {
    const id = requireString(sessionId, "sessionId", 200);
    const result = await this.#call(() => this.bridge.archiveSession(id), "archive session");
    return { archived: result?.archived !== false, archivedSessionIds: Array.isArray(result?.archivedSessionIds) ? result.archivedSessionIds : [] };
  }

  async selectModel(sessionId, body) {
    const id = requireString(sessionId, "sessionId", 200);
    const provider = requireString(body?.provider, "provider", 120);
    const model = requireString(body?.model, "model", 200);
    const selection = { provider, model };
    if (body?.reasoningEffort !== undefined) selection.reasoningEffort = requireString(body.reasoningEffort, "reasoningEffort", 60);
    let result;
    try {
      result = await this.#call(() => this.bridge.selectModel(id, selection), "select model");
    } catch (error) {
      // DSH: "Select an available model before sending a message." — the client
      // sent a provider/model outside the catalog, which is a 400, not a 500.
      if (error instanceof ApiError && error.code === "internal" && INVALID_MODEL_SELECTION_PATTERN.test(error.message)) {
        throw apiError("invalid-argument", error.message);
      }
      throw error;
    }
    return { selected: isRecord(result?.selected) ? result.selected : selection };
  }

  async models() {
    const catalog = await this.#call(() => this.bridge.modelCatalog(), "model catalog");
    return isRecord(catalog) ? catalog : { default: null, routableProviders: [], groups: [], failures: [] };
  }

  async teamMode(sessionId) {
    const id = requireString(sessionId, "sessionId", 200);
    return this.#call(() => this.bridge.teamMode(id), "team mode");
  }

  async setTeamMode(sessionId, body) {
    const id = requireString(sessionId, "sessionId", 200);
    const enabled = body?.enabled === true;
    return this.#call(() => this.bridge.setTeamMode(id, enabled), "set team mode");
  }

  async approvals() {
    try {
      const result = await this.#call(() => this.bridge.listApprovals(), "list approvals");
      const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
      return { items: items.filter((item) => isRecord(item) && typeof item.id === "string") };
    } catch (error) {
      // The bridge is authoritative; the local mirror only rescues a bridge that
      // cannot enumerate. Never invent approvals it never announced.
      if (this.pendingApprovals.size > 0) return { items: [...this.pendingApprovals.values()] };
      throw error;
    }
  }

  async answerApproval(approvalId, body) {
    const id = requireString(approvalId, "approvalId", 200);
    const decision = requireString(body?.decision, "decision", 32);
    if (decision !== "allow" && decision !== "reject") throw apiError("invalid-argument", "decision must be \"allow\" or \"reject\"");
    let result;
    try {
      result = await this.#call(() => this.bridge.answerApproval(id, decision), "answer approval");
    } finally {
      this.pendingApprovals.delete(id);
    }
    const outcome = result?.outcome === undefined || result?.outcome === null
      ? (decision === "allow" ? "allowed" : "rejected")
      : normalizeOutcome(result.outcome);
    return { resolved: result?.resolved !== false, outcome };
  }

  /** Pending `ask_user_question` batches (mirror of the bridge state). */
  async questions() {
    try {
      const result = await this.#call(() => this.bridge.listQuestions(), "list questions");
      const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
      return { items: items.filter((item) => isRecord(item) && typeof item.id === "string") };
    } catch (error) {
      if (this.pendingQuestions.size > 0) return { items: [...this.pendingQuestions.values()] };
      throw error;
    }
  }

  /**
   * Answer one pending question batch.
   * Body: `{ answers: [{ questionId, selected: string[], custom?: string }], declined?: boolean }`.
   */
  async answerQuestion(questionId, body) {
    const id = requireString(questionId, "questionId", 200);
    const declined = body?.declined === true;
    if (!declined && body?.answers !== undefined && !Array.isArray(body.answers)) {
      throw apiError("invalid-argument", "answers must be an array");
    }
    let result;
    try {
      result = await this.#call(() => this.bridge.answerQuestion(id, { answers: body?.answers, declined }), "answer question");
    } finally {
      this.pendingQuestions.delete(id);
    }
    return { resolved: result?.resolved !== false, outcome: result?.outcome === "declined" ? "declined" : "answered" };
  }

  async revokeDevice(deviceId) {    if (typeof deviceId !== "string" || deviceId.length === 0) throw apiError("invalid-argument", "deviceId is required");
    const removed = await this.devices.revoke(deviceId);
    if (removed) {
      this.e2eSessions?.dropDevice(deviceId);
      await this.closeDeviceSubscriptions(deviceId, "device-removed");
      this.presence.delete(deviceId);
      this.hub.closeDevice(deviceId, { event: "error", data: { code: "unauthorized", message: "device revoked" }, reason: "revoked" });
    }
    return { removed: true };
  }

  async closeSessionSubscriptions(sessionId, reason) {
    for (const record of [...this.subscriptions.values()]) {
      if (record.sessionId === sessionId) await this.#closeSubscription(record, reason);
    }
  }

  async closeDeviceSubscriptions(deviceId, reason) {
    for (const record of [...this.subscriptions.values()]) {
      if (record.deviceId === deviceId) await this.#closeSubscription(record, reason);
    }
  }

  /** Callbacks handed to DshBridge at construction. */
  bridgeHandlers() {
    return {
      onSessionAdded: (row) => {
        if (!isRecord(row) || typeof row.sessionId !== "string") return;
        this.sessionStates.set(row.sessionId, {
          running: row.running === true,
          active: typeof row.active === "boolean" ? row.active : row.agentAvailable !== false
        });
        this.hub.broadcast("session.added", { row });
      },
      onSessionRemoved: (sessionId) => {
        if (typeof sessionId !== "string") return;
        this.sessionStates.delete(sessionId);
        void this.closeSessionSubscriptions(sessionId, "session-removed");
        this.hub.broadcast("session.removed", { sessionId });
      },
      onSessionStatus: (info) => {
        if (!isRecord(info) || typeof info.sessionId !== "string") return;
        const previous = this.sessionStates.get(info.sessionId);
        const running = Boolean(info.running);
        // DSH's status event only carries running; keep the last known
        // availability (or infer it from a running turn) instead of sending false.
        const active = typeof info.active === "boolean"
          ? info.active
          : running
            ? true
            : previous?.active ?? true;
        this.sessionStates.set(info.sessionId, { running, active });
        this.hub.broadcast("session.status", { sessionId: info.sessionId, running, active });
      },
      onApprovalRequest: (request) => {
        if (!isRecord(request) || typeof request.id !== "string") return;
        this.pendingApprovals.set(request.id, request);
        this.hub.broadcast("approval.request", request);
      },
      onApprovalResolved: (info) => {
        if (!isRecord(info) || typeof info.id !== "string") return;
        this.pendingApprovals.delete(info.id);
        this.hub.broadcast("approval.resolved", { id: info.id, outcome: normalizeOutcome(info.outcome) });
      },
      onQuestionRequest: (request) => {
        if (!isRecord(request) || typeof request.id !== "string") return;
        this.pendingQuestions.set(request.id, request);
        this.hub.broadcast("question.request", request);
      },
      onQuestionResolved: (info) => {
        if (!isRecord(info) || typeof info.id !== "string") return;
        this.pendingQuestions.delete(info.id);
        const outcome = info.outcome === "answered" ? "answered" : info.outcome === "declined" ? "declined" : "cancelled";
        this.hub.broadcast("question.resolved", { id: info.id, outcome });
      }
    };
  }

  /** Announce an SSE connection: hello, plus any snapshot that was sent too early. */
  onSSEConnect(deviceId, connection) {
    const subscriptions = [];
    for (const record of this.subscriptions.values()) {
      if (record.closed || record.deviceId !== deviceId) continue;
      subscriptions.push({ subscriptionId: record.subscriptionId, sessionId: record.sessionId });
    }
    this.hub.send(connection, "hello", {
      protocol: this.protocolVersion,
      serverTime: this.now(),
      hostId: this.hostDescriptor().hostId,
      subscriptions
    });
    for (const record of this.subscriptions.values()) {
      if (record.closed || record.deviceId !== deviceId) continue;
      if (record.lastSnapshot !== null && record.snapshotWritten !== true) {
        record.snapshotWritten = this.hub.send(connection, "session.snapshot", this.#snapshotData(record, record.lastSnapshot)) === true;
      }
    }
  }

  /** Release follow handles and forget subscriptions. */
  async dispose() {
    for (const record of [...this.subscriptions.values()]) {
      record.closed = true;
      try {
        await record.handle?.close?.();
      } catch (error) {
        this.logger?.warn?.("dsh-remote: closing follow handle failed: " + error.message);
      }
    }
    this.subscriptions.clear();
    this.subscriptionsBySession.clear();
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    this.promptRequests.clear();
    this.sessionStates.clear();
  }

  async #assertSessionExists(sessionId, what) {
    if (this.bridge === null) {
      throw apiError("internal", "dsh-remote bridge is not ready");
    }
    try {
      await this.bridge.getSession(sessionId);
    } catch (error) {
      const mapped = mapBridgeError(error, what);
      if (mapped.code === "session-not-found") throw mapped;
      // A probe failure that is not about existence must not block a valid session.
      this.logger?.debug?.("dsh-remote: existence probe for " + sessionId + " failed: " + mapped.message);
    }
  }

  #recallPrompt(key) {
    const entry = this.promptRequests.get(key);
    if (entry === undefined) return null;
    if (this.now() - entry.at > REQUEST_ID_TTL_MS) {
      this.promptRequests.delete(key);
      return null;
    }
    if (entry.settled && entry.response !== null) return { ...entry.response };
    return entry.promise;
  }

  #prunePromptRequests() {
    if (this.promptRequests.size <= REQUEST_ID_MAX) return;
    for (const [key, entry] of this.promptRequests) {
      if (this.promptRequests.size <= REQUEST_ID_MAX) break;
      if (!entry.settled) continue;
      this.promptRequests.delete(key);
    }
  }

  #onFollowFrame(record, kind, payload) {
    if (record.closed) return;
    if (kind === "snapshot") {
      this.#sendSnapshot(record, payload);
      return;
    }
    if (kind === "closed" || kind === "error") {
      // The bridge reports the end of a follow stream explicitly; never leave
      // the subscription dangling on the App side.
      if (kind === "error") {
        this.hub.sendTo(record.deviceId, "error", {
          code: asString(payload?.code) ?? "stream-unavailable",
          message: asString(payload?.message) ?? "session stream failed"
        });
      }
      void this.#closeSubscription(record, kind === "closed" ? asString(payload?.reason) ?? "upstream-ended" : "stream-error");
      return;
    }
    const base = { subscriptionId: record.subscriptionId, sessionId: record.sessionId };
    if (kind === "event") {
      this.#sendFrame(record, "session.event", { ...base, event: payload });
    } else if (kind === "assistant") {
      this.#sendFrame(record, "session.assistant", { ...base, frame: payload });
    } else if (kind === "state") {
      this.#sendFrame(record, "session.state", { ...base, state: payload });
    } else {
      this.#sendFrame(record, "session.other", { ...base, frame: payload });
    }
  }

  #sendSnapshot(record, payload) {
    const snapshot = isRecord(payload) ? payload : {};
    // Send the host's own (small) snapshot immediately, like the pre-0.3.26 code
    // did: the phone attaches its event stream a moment later, so anything that
    // waits for the history fill leaves the app on a skeleton until the fill
    // finishes — which on a long session is many seconds.
    this.#emitSnapshot(record, snapshot);
    void this.#fillAndSendSnapshot(record, snapshot);
  }

  /** One snapshot frame, trimmed to the record window and remembered for replay. */
  #emitSnapshot(record, snapshot) {
    const allRecords = Array.isArray(snapshot.records) ? snapshot.records : [];
    const limit = this.snapshotRecordLimit;
    const countKept = allRecords.length > limit ? allRecords.slice(-limit) : allRecords;
    const fitted = fitNewestRecords(countKept);
    const kept = fitted.records;
    const trimmed = kept.length < allRecords.length || fitted.trimmed;
    const seqs = kept.map(recordEventSeq).filter((value) => value !== undefined);
    const view = {
      ...snapshot,
      records: kept,
      ...(seqs.length > 0 ? { cursor: Math.min(...seqs) } : {}),
      hasMore: Boolean(snapshot.hasMore) || trimmed,
    };
    record.snapshotDelivered = true;
    record.lastSnapshot = view;
    record.snapshotWritten = this.hub.sendTo(record.deviceId, "session.snapshot", this.#snapshotData(record, view)) === true;
    record.lastSnapshotKey = JSON.stringify([view.cursor ?? null, kept.length, view.header?.id ?? null]);
  }

  async #fillAndSendSnapshot(record, snapshot) {
    let records = Array.isArray(snapshot.records) ? snapshot.records : [];
    let hasMore = Boolean(snapshot.hasMore);
    const want = this.snapshotFillMessages;
    let filled = false;
    if (want > 0 && this.bridge !== null && countMessageRecords(records) < want && hasMore) {
      try {
        const seqs = records.map(recordEventSeq).filter((value) => value !== undefined);
        const beforeSeq = seqs.length > 0 ? Math.min(...seqs) - 1 : undefined;
        const page = await this.bridge.history(record.sessionId, {
          maxMessages: want,
          ...(beforeSeq === undefined || beforeSeq < 0 ? {} : { beforeSeq }),
        });
        if (page && Array.isArray(page.records) && page.records.length > 0) {
          records = mergeRecordLists(page.records, records);
          hasMore = page.hasMore === true;
          filled = true;
        }
      } catch (error) {
        this.logger?.debug?.('snapshot fill failed: ' + (error?.message ?? error));
      }
    }
    // Only trim what the host itself handed over: a filled page is already
    // bounded by the fill budget, and trimming would undo it.
    const limit = filled ? records.length : this.snapshotRecordLimit;
    const countTrimmed = records.length > limit;
    const fitted = fitNewestRecords(countTrimmed ? records.slice(-limit) : records);
    const kept = fitted.records;
    const trimmed = countTrimmed || fitted.trimmed;
    const seqs = kept.map(recordEventSeq).filter((value) => value !== undefined);
    const view = {
      ...snapshot,
      records: kept,
      ...(seqs.length > 0 ? { cursor: Math.min(...seqs) } : {}),
      hasMore: hasMore || trimmed,
    };
    // Same key shape as #emitSnapshot: a fill that brought nothing new must not
    // push a duplicate frame.
    const key = JSON.stringify([view.cursor ?? null, kept.length, view.header?.id ?? null]);
    record.snapshotDelivered = true;
    record.lastSnapshot = view;
    if (record.lastSnapshotKey === key) return;
    record.lastSnapshotKey = key;
    record.snapshotWritten = this.hub.sendTo(record.deviceId, "session.snapshot", this.#snapshotData(record, view)) === true;
  }

  #snapshotData(record, snapshot) {
    return {
      subscriptionId: record.subscriptionId,
      sessionId: record.sessionId,
      header: isRecord(snapshot.header) ? snapshot.header : null,
      records: Array.isArray(snapshot.records) ? snapshot.records : [],
      hasMore: Boolean(snapshot.hasMore),
      cursor: asNonNegativeInt(snapshot.cursor) ?? null,
      projections: isRecord(snapshot.projections) ? snapshot.projections : null,
      assistantStream: snapshot.assistantStream ?? null
    };
  }

  #sendFrame(record, event, data) {
    this.hub.sendTo(record.deviceId, event, data);
  }

  async #closeSubscription(record, reason) {
    if (record.closed) return;
    record.closed = true;
    this.subscriptions.delete(record.subscriptionId);
    if (this.subscriptionsBySession.get(record.key) === record) this.subscriptionsBySession.delete(record.key);
    try {
      await record.handle?.close?.();
    } catch (error) {
      this.logger?.warn?.("dsh-remote: closing follow handle failed: " + error.message);
    }
    this.hub.sendTo(record.deviceId, "subscription.closed", {
      subscriptionId: record.subscriptionId,
      sessionId: record.sessionId,
      reason
    });
  }

  async #call(operation, what) {
    if (this.bridge === null) throw apiError("internal", "dsh-remote bridge is not ready");
    try {
      return await operation();
    } catch (error) {
      const mapped = mapBridgeError(error, what);
      // A missing/renamed in-process DSH method surfaces as a TypeError. When
      // the startup compatibility check already names the broken API, report
      // that actionable diagnosis instead of a cryptic "internal error".
      if (mapped.code === "internal" && /is not a function|is not defined|Cannot read propert/i.test(mapped.message)) {
        let report = null;
        try {
          report = typeof this.bridge.compatibilityInfo === "function" ? this.bridge.compatibilityInfo() : null;
        } catch { /* diagnostics must not replace the original failure */ }
        const errors = Array.isArray(report?.issues)
          ? report.issues.filter((issue) => issue?.severity === "error")
          : [];
        if (errors.length > 0) {
          throw apiError("feature-unavailable",
            what + " 失败：检测到 DSH 接口不兼容 —— "
              + errors.map((issue) => issue.id + ": " + issue.message).join("; "),
            { compatibility: errors });
        }
      }
      throw mapped;
    }
  }
}
