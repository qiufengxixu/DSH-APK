/**
 * HTTP surface. Routes are a flat table (method + path pattern); the flow is
 *   security headers -> loopback gate -> auth -> rate limit -> body limit ->
 *   handler.
 * Handlers return {status?, body?, html?, headers?} and errors become protocol
 * JSON automatically.
 */
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, apiError } from "./errors.mjs";
import { parseByteRange } from "./range.mjs";
import { b64uDecode, b64uEncode, blobNonce, hkdf, sealWithNonce, utf8 } from "../crypto/box.mjs";
import {
  clientIp,
  isLoopbackAddress,
  isLocalHostHeader,
  readBody,
  readJsonBody,
  respondAndDrop,
  sendError,
  sendHtml,
  sendJson,
  setCommonHeaders
} from "./http-util.mjs";
import { RateLimiter } from "./ratelimit.mjs";

const SMALL_BODY_LIMIT = 64 * 1024;
const DEFAULT_BODY_LIMIT = 1024 * 1024;
const PROMPT_BODY_LIMIT = 96 * 1024 * 1024;

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match === null) return null;
  const token = match[1].trim();
  return token.length === 0 ? null : token;
}

function decodeParam(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function setCorsHeaders(res) {
  if (res.headersSent) return;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
  res.setHeader("Access-Control-Max-Age", "600");
}

/**
 * Create the HTTP server around a RemoteService.
 *
 * @param {{
 *   service: import("./service.mjs").RemoteService,
 *   devices: import("../auth/devices.mjs").DeviceStore,
 *   pairing: import("../auth/pairing.mjs").PairingManager,
 *   hub: import("./sse.mjs").EventHub,
 *   config: {host: string, port: number},
 *   protocolVersion: number,
 *   pluginVersion: string,
 *   renderPairingPage: () => Promise<string>|string,
 *   panel?: {handle: Function},
 *   logger?: object,
 *   now?: () => number,
 *   rateLimit?: {rate?: number, burst?: number},
 *   pairRateLimit?: {rate?: number, burst?: number}
 * }} options
 */
export function createRemoteServer(options) {
  const { service, devices, pairing, hub, config, protocolVersion, renderPairingPage } = options;
  const e2eSessions = options.e2eSessions ?? null;
  const pairingRequests = options.pairingRequests ?? null;
  const hostKey = typeof options.hostKey === "string" ? options.hostKey : null;
  const logger = options.logger;
  const errorLog = typeof options.errorLog === "string" && options.errorLog.length > 0 ? options.errorLog : undefined;
  const now = options.now ?? Date.now;
  const rateLimiter = new RateLimiter({
    rate: options.rateLimit?.rate ?? 30,
    burst: options.rateLimit?.burst ?? 60,
    now
  });
  const pairLimiter = new RateLimiter({
    rate: options.pairRateLimit?.rate ?? 1,
    burst: options.pairRateLimit?.burst ?? 10,
    now,
    maxKeys: 256
  });

  async function handlePair({ req, ip }) {
    const limit = pairLimiter.check("pair:" + ip);
    if (!limit.allowed) throw apiError("rate-limited", "too many pairing attempts", undefined, { retryAfterMs: limit.retryAfterMs });
    const body = await readJsonBody(req, SMALL_BODY_LIMIT);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (code.length === 0) throw apiError("invalid-argument", "code is required");
    const verdict = pairing.verify(code);
    if (!verdict.ok) {
      throw new ApiError(verdict.status, verdict.code, verdict.message, undefined, { retryAfterMs: verdict.retryAfterMs });
    }
    const paired = await devices.pair({
      deviceId: body.deviceId,
      name: body.deviceName,
      platform: body.platform,
      appVersion: body.appVersion
    });
    logger?.info?.("dsh-remote: paired device " + paired.device.name + " (" + paired.device.platform + ")");
    return {
      status: 200,
      body: {
        protocol: protocolVersion,
        token: paired.token,
        deviceId: paired.device.deviceId,
        host: service.pairingHostPayload()
      }
    };
  }

  function handleEvents({ req, res, device }) {
    const session = req?.dshSession ?? null;
    const connection = hub.add({
      deviceId: device.deviceId,
      res,
      ...(session !== null && e2eSessions !== null
        ? { seal: (event, data) => e2eSessions.sealEvent(session, event, data) }
        : {})
    });
    try {
      service.onSSEConnect(device.deviceId, connection);
    } catch (error) {
      logger?.warn?.("dsh-remote: hello failed: " + error.message);
    }
    return null;
  }

  /**
   * Read one encrypted request from the phone: session header + sequence +
   * base64url ciphertext envelope `{ m, p, q, b }`.
   */
  async function readSessionEnvelope(req) {
    if (e2eSessions === null) throw apiError("feature-unavailable", "encrypted sessions are not available");
    const sessionId = req.headers["x-dsh-session"];
    const session = typeof sessionId === "string" && sessionId.length > 0 ? e2eSessions.get(sessionId) : null;
    if (session === null) throw apiError("unauthorized", "unknown or expired session");
    const record = devices.keyRecord(session.deviceId);
    if (record === null) {
      e2eSessions.dropDevice(session.deviceId);
      throw apiError("unauthorized", "device revoked");
    }
    const seq = Number(req.headers["x-dsh-seq"]);
    const raw = await readBody(req, PROMPT_BODY_LIMIT * 2);
    const plaintext = e2eSessions.openFromPhone(session, seq, raw.toString("utf8").trim());
    if (plaintext === null) throw apiError("unauthorized", "invalid encrypted request");
    let envelope;
    try {
      envelope = JSON.parse(Buffer.from(plaintext).toString("utf8"));
    } catch {
      throw apiError("invalid-argument", "encrypted request is not JSON");
    }
    if (envelope === null || typeof envelope !== "object" || Array.isArray(envelope)) {
      throw apiError("invalid-argument", "encrypted request must be an object");
    }
    return { session, record, envelope };
  }

  /**
   * POST /v1/e2e — one encrypted JSON request: the envelope carries the real
   * method, path, query and body; the response is sealed with the same session.
   */
  async function handleE2E({ req, res, ip }) {
    let session = null;
    try {
      const opened = await readSessionEnvelope(req);
      session = opened.session;
      const { record, envelope } = opened;
      const method = typeof envelope.m === "string" ? envelope.m.toUpperCase() : "";
      const targetPath = typeof envelope.p === "string" ? envelope.p : "";
      const targetQuery = typeof envelope.q === "string" ? envelope.q : "";
      if (method.length === 0 || !targetPath.startsWith("/v1/")) {
        throw apiError("invalid-argument", "invalid encrypted envelope");
      }
      let targetUrl;
      try {
        targetUrl = new URL(targetPath + (targetQuery.length > 0 ? "?" + targetQuery : ""), "http://localhost");
      } catch {
        throw apiError("invalid-argument", "invalid encrypted path");
      }
      const pathname = targetUrl.pathname.length > 1 ? targetUrl.pathname.replace(/\/+$/, "") : targetUrl.pathname;
      let selected = null;
      let pathMatched = false;
      for (const route of routes) {
        const match = route.pattern.exec(pathname);
        if (match === null) continue;
        pathMatched = true;
        if (route.method === method) {
          selected = { route, params: match.slice(1) };
          break;
        }
      }
      if (selected === null) {
        throw pathMatched
          ? new ApiError(405, "invalid-argument", "method " + method + " is not allowed on " + pathname)
          : apiError("not-found", "unknown endpoint " + pathname);
      }
      const { route, params } = selected;
      if (route.public === true || route.sessionAuth === true || route.streaming === true || route.pathToken === true) {
        throw apiError("invalid-argument", "this endpoint cannot be called through /v1/e2e");
      }
      if (route.blobOnly === true) {
        throw apiError("invalid-argument", "binary endpoints must use /v1/e2e/blob");
      }
      if (method === "GET" && /^\/v1\/sessions\/[^/]+\/file$/.test(pathname) &&
          targetUrl.searchParams.get("format") !== "text") {
        throw apiError("invalid-argument", "binary file reads must use /v1/e2e/blob");
      }
      const limit = rateLimiter.check(record.deviceId);
      if (!limit.allowed) {
        throw new ApiError(429, "rate-limited", "request rate limit exceeded", undefined, { retryAfterMs: limit.retryAfterMs });
      }
      const body = envelope.b === undefined ? {} : envelope.b;
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw apiError("invalid-argument", "body must be a JSON object");
      }
      if (route.bodyLimit !== undefined) {
        const size = Buffer.byteLength(JSON.stringify(body));
        if (size > route.bodyLimit) {
          throw new ApiError(413, "invalid-argument", "request body exceeds " + route.bodyLimit + " bytes");
        }
      }
      const fakeRes = {
        headersSent: false,
        writeHead() { throw apiError("invalid-argument", "this endpoint writes directly and cannot use /v1/e2e"); },
        write() {},
        end() {}
      };
      const result = await route.handler({
        req,
        res: fakeRes,
        url: targetUrl,
        params,
        query: targetUrl.searchParams,
        body,
        device: record,
        ip
      });
      if (result === null || result === undefined) {
        throw apiError("internal", "endpoint produced no JSON response");
      }
      sendJson(res, result.status ?? 200, e2eSessions.sealToPhone(session, result.body ?? {}), result.headers);
    } catch (error) {
      if (session === null || res.headersSent) {
        sendError(res, error);
        return;
      }
      const status = error instanceof ApiError ? error.status : 500;
      if (!(error instanceof ApiError)) {
        logger?.warn?.("dsh-remote: e2e request failed: " + (error?.stack ?? error));
      }
      const payload = error instanceof ApiError
        ? {
            error: {
              code: error.code,
              message: error.message,
              ...(error.details === undefined ? {} : { details: error.details })
            }
          }
        : { error: { code: "internal", message: "internal error" } };
      sendJson(res, status, e2eSessions.sealToPhone(session, payload));
    }
  }

  /**
   * POST /v1/e2e/blob — encrypted binary download (attachments, workspace files).
   * The body is framed: [4-byte BE length][secretbox(chunk)] with a per-response
   * random 16-byte nonce prefix (sent in `x-dsh-blob`).
   */
  async function handleE2EBlob({ req, res }) {
    let session = null;
    try {
      const opened = await readSessionEnvelope(req);
      session = opened.session;
      const { envelope } = opened;
      const targetPath = typeof envelope.p === "string" ? envelope.p : "";
      const targetQuery = typeof envelope.q === "string" ? envelope.q : "";
      const rangeHeader = typeof envelope.r === "string" && envelope.r.length > 0 ? envelope.r : undefined;
      let data = null;
      let stream = null;
      let streamPath = undefined;
      let total;
      let contentType = "application/octet-stream";
      const attachMatch = /^\/v1\/attachments\/([^/]+)$/.exec(targetPath);
      const fileMatch = /^\/v1\/sessions\/([^/]+)\/file$/.exec(targetPath);
      if (attachMatch !== null) {
        const raw = decodeParam(attachMatch[1]);
        const match = /^sha256:([a-f0-9]{64})$/.exec(raw);
        if (match === null) throw apiError("invalid-argument", "attachmentId must be sha256:<hex>");
        if (typeof attachmentsRoot !== "string" || attachmentsRoot.length === 0) {
          throw apiError("internal", "attachment storage is not configured");
        }
        try {
          data = await readFile(join(attachmentsRoot, match[1].slice(0, 2), match[1]));
        } catch {
          throw apiError("not-found", "attachment not found");
        }
        contentType = sniffImageType(data);
        total = data.length;
      } else if (fileMatch !== null) {
        const query = new URLSearchParams(targetQuery);
        const result = await service.readFile(decodeParam(fileMatch[1]), query);
        if (result && typeof result.stream === "object" && result.stream !== null && typeof result.stream.pipe === "function") {
          stream = result.stream;
          total = typeof result.size === "number" && Number.isFinite(result.size) && result.size >= 0 ? result.size : undefined;
          streamPath = typeof result.path === "string" ? result.path : undefined;
        } else if (result && result.data) {
          data = result.data;
          total = data.length;
          contentType = sniffImageType(data);
        } else {
          throw apiError("not-found", "file not found");
        }
      } else {
        throw apiError("invalid-argument", "unsupported encrypted blob path");
      }
      let range;
      if (total !== undefined) {
        range = parseByteRange(rangeHeader, total);
        if (range === "invalid") {
          res.writeHead(416, {
            "content-range": "bytes */" + String(total),
            "accept-ranges": "bytes",
            "cache-control": "no-store"
          });
          res.end();
          return;
        }
      }
      const prefix = new Uint8Array(randomBytes(16));
      const blobKey = e2eSessions.blobKey(session, prefix);
      const headers = {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-dsh-blob": b64uEncode(prefix),
        "x-dsh-plain-type": contentType
      };
      if (total !== undefined) {
        if (range !== undefined) {
          headers["content-range"] = "bytes " + range.start + "-" + range.end + "/" + total;
          headers["x-dsh-plain-length"] = String(range.end - range.start + 1);
        } else {
          headers["x-dsh-plain-length"] = String(total);
        }
      }
      res.writeHead(range !== undefined && total !== undefined ? 206 : 200, headers);
      let counter = 0;
      // 每一帧解密后手机要写一次文件：帧大一些（512 KB）能明显减少 JS↔原生
      // 的桥接次数和帧头开销，回传速度更快。
      const BLOB_FRAME_BYTES = 512 * 1024;
      const writeFrame = (chunk) => {
        const sealed = sealWithNonce(blobKey, blobNonce(prefix, counter), chunk);
        counter += 1;
        const frame = Buffer.allocUnsafe(4 + sealed.length);
        frame.writeUInt32BE(sealed.length, 0);
        frame.set(sealed, 4);
        return res.write(frame);
      };
      const waitForDrain = () => new Promise((resolve, reject) => {
        const cleanup = () => {
          res.off("drain", onDrain);
          res.off("close", onClose);
          res.off("error", onError);
        };
        const onDrain = () => { cleanup(); resolve(); };
        const onClose = () => { cleanup(); resolve(); };
        const onError = (error) => { cleanup(); reject(error); };
        res.once("drain", onDrain);
        res.once("close", onClose);
        res.once("error", onError);
      });
      if (data !== null) {
        const slice = range !== undefined ? data.subarray(range.start, range.end + 1) : data;
        for (let offset = 0; offset < slice.length; offset += BLOB_FRAME_BYTES) {
          // 手机端解不过来时会反压：等 socket 缓冲腾出再继续，别把整个文件堆在内存里。
          if (!writeFrame(slice.subarray(offset, offset + BLOB_FRAME_BYTES))) await waitForDrain();
        }
        res.end();
        return;
      }
      await new Promise((resolve, reject) => {
        const source = range !== undefined && streamPath !== undefined
          ? createReadStream(streamPath, { start: range.start, end: range.end, highWaterMark: BLOB_FRAME_BYTES })
          : stream;
        let settled = false;
        const finish = (error) => {
          if (settled) return;
          settled = true;
          res.off("drain", onDrain);
          res.off("close", onClose);
          if (error) reject(error);
          else resolve();
        };
        const onDrain = () => source.resume?.();
        const onClose = () => {
          source.destroy?.();
          finish();
        };
        res.once("close", onClose);
        source.on("data", (chunk) => {
          try {
            if (!writeFrame(chunk)) {
              source.pause?.();
              res.once("drain", onDrain);
            }
          } catch (error) {
            finish(error);
            source.destroy?.();
          }
        });
        source.on("end", () => finish());
        source.on("error", (error) => finish(error));
      });
      res.end();
    } catch (error) {
      if (res.headersSent) {
        res.destroy?.();
        return;
      }
      sendError(res, error);
    }
  }

  async function handlePairStart({ req, ip }) {
    if (pairingRequests === null) throw apiError("feature-unavailable", "pairing confirmation is not available");
    const limit = pairLimiter.check("pair:" + ip);
    if (!limit.allowed) {
      throw new ApiError(429, "rate-limited", "too many pairing attempts", undefined, { retryAfterMs: limit.retryAfterMs });
    }
    const body = await readJsonBody(req, SMALL_BODY_LIMIT);
    const started = pairingRequests.start({
      pubKey: body.pubKey,
      deviceName: body.deviceName,
      platform: body.platform,
      appVersion: body.appVersion,
      deviceId: body.deviceId,
      ip
    });
    return {
      body: {
        protocol: protocolVersion,
        requestId: started.requestId,
        hostKey: started.hostKey,
        expiresAt: started.expiresAt
      }
    };
  }

  async function handlePairVerify({ req, ip }) {
    if (pairingRequests === null) throw apiError("feature-unavailable", "pairing confirmation is not available");
    const limit = pairLimiter.check("pair:" + ip);
    if (!limit.allowed) {
      throw new ApiError(429, "rate-limited", "too many pairing attempts", undefined, { retryAfterMs: limit.retryAfterMs });
    }
    const body = await readJsonBody(req, SMALL_BODY_LIMIT);
    const request = pairingRequests.get(body.requestId);
    if (request === null) throw apiError("pairing-expired", "pairing request not found or expired");
    const opened = pairingRequests.openFromPhone(request, body.data);
    if (opened === null || typeof opened.code !== "string") {
      throw apiError("invalid-argument", "invalid encrypted pairing payload");
    }
    pairingRequests.verify(request, opened.code);
    const sealed = pairingRequests.sealToPhone(request, { ok: true });
    return { body: { data: sealed.data } };
  }

  async function handlePairStatus({ req }) {
    if (pairingRequests === null) throw apiError("feature-unavailable", "pairing confirmation is not available");
    const body = await readJsonBody(req, SMALL_BODY_LIMIT);
    const request = pairingRequests.get(body.requestId);
    if (request === null) throw apiError("pairing-expired", "pairing request not found or expired");
    const opened = pairingRequests.openFromPhone(request, body.data);
    if (opened === null) throw apiError("invalid-argument", "invalid encrypted pairing payload");
    const payload = request.state === "approved"
      ? { state: "approved", token: request.token, deviceId: request.deviceId, protocol: protocolVersion }
      : { state: request.state };
    return { body: { data: pairingRequests.sealToPhone(request, payload).data } };
  }

  async function handleHandshake({ req }) {
    if (e2eSessions === null) throw apiError("feature-unavailable", "encrypted sessions are not available");
    const body = await readJsonBody(req, SMALL_BODY_LIMIT);
    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    let keyHash;
    const record = deviceId.length > 0 ? devices.keyRecord(deviceId) : null;
    if (record !== null && typeof record.keyHash === "string") {
      keyHash = record.keyHash;
    } else if (record !== null) {
      // 升级迁移：插件 0.3.42 之前配对的设备没有 keyHash。新版 App 会在这一个
      // 请求里带上旧的 bearer token（旧协议本来就这么传）；验证 token 属于这台
      // 设备后，用 SHA-512(token) 补上 keyHash，之后不再需要明文 token。
      const token = bearerToken(req);
      const authenticated = token === null ? null : devices.authenticate(token);
      if (authenticated !== null && authenticated.deviceId === deviceId) {
        const adopted = createHash("sha512").update(token, "utf8").digest("hex");
        if (await devices.adoptKeyHash(deviceId, adopted)) {
          keyHash = adopted;
          logger?.info?.("dsh-remote: upgraded legacy pairing for device " + deviceId + " to encrypted sessions");
        }
      }
    }
    const result = e2eSessions.handshake({
      deviceId,
      pubKey: body.pubKey,
      ...(Array.isArray(body.caps) ? { caps: body.caps.filter((cap) => typeof cap === "string") } : {}),
      ...(keyHash === undefined ? {} : { keyHash })
    });
    if (result === null) {
      throw new ApiError(401, "repair-required", "this device must pair again to enable encryption");
    }
    return { body: { protocol: protocolVersion, ...result } };
  }

  async function handlePairDecision({ req }) {
    if (pairingRequests === null) throw apiError("feature-unavailable", "pairing confirmation is not available");
    const body = await readJsonBody(req, SMALL_BODY_LIMIT);
    if (body.approve === true) {
      await pairingRequests.approve(body.requestId, devices);
      return { body: { ok: true, state: "approved" } };
    }
    pairingRequests.deny(body.requestId);
    return { body: { ok: true, state: "denied" } };
  }

  const routes = [
    {
      method: 'GET',
      pattern: /^\/v1\/sessions\/([^/]+)\/changes\/(\d+)(?:\/(\d+))?$/,
      handler: async ({ params }) => ({ body: await service.changes(decodeParam(params[0]), params[1], params[2]) })
    },
    {
      method: 'GET',
      pattern: /^\/v1\/sessions\/([^/]+)\/file$/,
      handler: async ({ params, query, req, res }) => {
        const result = await service.readFile(decodeParam(params[0]), query);
        if (query.get('format') === 'text') return { body: result };
        // Big files come back as a stream (DSH's own reader caps at 32 MB).
        if (result && typeof result.stream === 'object' && result.stream !== null && typeof result.stream.pipe === 'function') {
          const total = typeof result.size === 'number' && Number.isFinite(result.size) && result.size >= 0 ? result.size : undefined;
          const range = total === undefined ? undefined : parseByteRange(req.headers.range, total);
          if (range === 'invalid') {
            // A resume the host cannot satisfy must fail loudly; answering 200
            // with the whole body would restart the transfer behind the app's back.
            res.writeHead(416, {
              'content-range': 'bytes */' + String(total),
              'accept-ranges': 'bytes',
              'cache-control': 'no-store'
            });
            res.end();
            return null;
          }
          if (range !== undefined && typeof result.path === 'string') {
            res.writeHead(206, {
              'content-type': 'application/octet-stream',
              'content-length': String(range.end - range.start + 1),
              'content-range': 'bytes ' + range.start + '-' + range.end + '/' + String(total),
              'accept-ranges': 'bytes',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff'
            });
            createReadStream(result.path, { start: range.start, end: range.end }).pipe(res);
            return null;
          }
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(result.size ?? ''),
            ...(total === undefined ? {} : { 'accept-ranges': 'bytes' }),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff'
          });
          result.stream.pipe(res);
          return null;
        }
        const data = result.data;
        const range = parseByteRange(req.headers.range, data.length);
        if (range === 'invalid') {
          res.writeHead(416, { 'content-range': 'bytes */' + String(data.length), 'accept-ranges': 'bytes' });
          res.end();
          return null;
        }
        if (range !== undefined) {
          const slice = data.subarray(range.start, range.end + 1);
          res.writeHead(206, {
            'content-type': sniffImageType(data.slice(range.start, range.start + 12)),
            'content-length': String(slice.length),
            'content-range': 'bytes ' + range.start + '-' + range.end + '/' + String(data.length),
            'accept-ranges': 'bytes',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff'
          });
          res.end(slice);
          return null;
        }
        res.writeHead(200, { 'content-type': sniffImageType(data), 'content-length': String(data.length),
          'accept-ranges': 'bytes',
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end(data);
        return null;
      }
    },
    {
      method: "GET",
      pattern: /^\/v1\/health$/,
      public: true,
      handler: () => ({ body: service.healthPayload() })
    },
    {
      // How this request reached the host: a LAN socket, a direct Tailscale path
      // or a DERP relay. Best effort - an unknown answer is still a 200.
      method: "GET",
      pattern: /^\/v1\/link$/,
      handler: async ({ ip }) => {
        if (typeof options.link?.inspect !== "function") {
          throw apiError("invalid-argument", "link inspection is not available on this host");
        }
        return { body: await options.link.inspect(ip) };
      }
    },
    {
      // The DeepSeek account signed in on this host, plus the wallet it reports.
      // Signed out is a normal answer, not an error.
      method: "GET",
      pattern: /^\/v1\/account$/,
      handler: async () => {
        if (typeof options.account?.inspect !== "function") {
          throw apiError("invalid-argument", "account inspection is not available on this host");
        }
        return { body: await options.account.inspect() };
      }
    },
    {
      // 看板的两个公开状态 JSON：经端到端加密给手机读（/v1/panel/<token> 是给
      // 系统浏览器用的代理，走不了加密通道）。
      method: "GET",
      pattern: /^\/v1\/panel-summary$/,
      handler: async () => {
        const proxy = options.panel;
        if (proxy === undefined || proxy === null || typeof proxy.summary !== "function") {
          return { body: { health: null, status: null } };
        }
        return { body: await proxy.summary() };
      }
    },
    {
      // Host-side WorkBuddy gateway check. The body carries the panel password
      // for this one request; nothing about it is stored or logged.
      method: "POST",
      pattern: /^\/v1\/workbuddy\/check$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ body }) => ({ body: await service.workbuddyCheck(body) })
    },
    {
      // Restart the DSH process on the computer. Returns first; the detached
      // helper stops the host and starts DSH again a moment later.
      method: "POST",
      pattern: /^\/v1\/host\/restart$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async () => ({ body: service.restartHost() })
    },
    {
      // Shut the computer down. The body must carry { confirm: true }.
      method: "POST",
      pattern: /^\/v1\/host\/shutdown$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ body }) => ({ body: service.shutdownHost(body) })
    },
    {
      // Restart the computer (not DSH). The body must carry { confirm: true }.
      method: "POST",
      pattern: /^\/v1\/host\/reboot$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ body }) => ({ body: service.rebootHost(body) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/pair$/,
      public: true,
      handler: () => {
        throw new ApiError(410, "upgrade-required", "电脑端已开启配对确认，请更新 App 后重新配对");
      }
    },
    {
      // 新配对流程（插件 0.3.42+）：start → verify（加密配对码）→ 电脑确认 → status（加密 token）
      method: "POST",
      pattern: /^\/v1\/pair\/start$/,
      public: true,
      handler: handlePairStart
    },
    {
      method: "POST",
      pattern: /^\/v1\/pair\/verify$/,
      public: true,
      handler: handlePairVerify
    },
    {
      method: "POST",
      pattern: /^\/v1\/pair\/status$/,
      public: true,
      handler: handlePairStatus
    },
    {
      // 端到端加密握手：设备 id + 临时公钥 → 会话 id + 电脑临时公钥 + 证明
      method: "POST",
      pattern: /^\/v1\/handshake$/,
      public: true,
      handler: handleHandshake
    },
    {
      // 加密请求：真实方法/路径/参数/body 都在密文里
      method: "POST",
      pattern: /^\/v1\/e2e$/,
      sessionAuth: true,
      handler: handleE2E
    },
    {
      // 加密二进制下载（附件 / 工作区文件）
      method: "POST",
      pattern: /^\/v1\/e2e\/blob$/,
      sessionAuth: true,
      handler: handleE2EBlob
    },
    {
      // 配对页（仅本机）轮询待确认的配对请求
      method: "GET",
      pattern: /^\/pair\/requests$/,
      loopback: true,
      public: true,
      handler: () => ({ body: { items: pairingRequests?.listPending() ?? [] } })
    },
    {
      // 配对页（仅本机）上的「允许 / 拒绝」
      method: "POST",
      pattern: /^\/pair\/decision$/,
      loopback: true,
      public: true,
      handler: handlePairDecision
    },
    {
      method: "GET",
      pattern: /^\/pair$/,
      loopback: true,
      public: true,
      handler: async () => ({
        html: await renderPairingPage(),
        headers: {
          // 配对页自己轮询 /pair/requests 和提交 /pair/decision（同源）
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-inline'; connect-src 'self'"
        }
      })
    },
    {
      method: "GET",
      pattern: /^\/v1\/events$/,
      queryToken: true,
      streaming: true,
      handler: handleEvents
    },
    {
      method: "GET",
      pattern: /^\/v1\/attachments\/([^/]+)$/,
      blobOnly: true,
      handler: handleAttachment
    },
    {
      method: "GET",
      pattern: /^\/v1\/host$/,
      handler: ({ device }) => ({ body: service.hostPayload(device.deviceId) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/sessions$/,
      handler: async ({ query }) => ({ body: await service.listSessions(query) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ body }) => ({ body: await service.createSession(body) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/sessions\/([^/]+)$/,
      handler: async ({ params }) => ({ body: await service.getSession(decodeParam(params[0])) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/sessions\/([^/]+)\/history$/,
      handler: async ({ params, query }) => ({ body: await service.history(decodeParam(params[0]), query) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/open$/,
      bodyLimit: DEFAULT_BODY_LIMIT,
      handler: async ({ params, body, device }) => ({ body: await service.open(device.deviceId, decodeParam(params[0]), body) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/close$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, device }) => ({ body: await service.close(device.deviceId, decodeParam(params[0])) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/prompt$/,
      bodyLimit: PROMPT_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.prompt(decodeParam(params[0]), body) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/sessions\/([^/]+)\/queue$/,
      handler: async ({ params }) => ({ body: await service.queue(decodeParam(params[0])) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/queue$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.updateQueue(decodeParam(params[0]), body) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/cancel$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params }) => ({ body: await service.cancel(decodeParam(params[0])) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/sessions\/([^/]+)\/commands$/,
      handler: async ({ params }) => ({ body: await service.commands(decodeParam(params[0])) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/command$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.runCommand(decodeParam(params[0]), body) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/rename$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.rename(decodeParam(params[0]), body) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/archive$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params }) => ({ body: await service.archive(decodeParam(params[0])) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/model$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.selectModel(decodeParam(params[0]), body) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/sessions\/([^/]+)\/team$/,
      handler: async ({ params }) => ({ body: await service.teamMode(decodeParam(params[0])) })
    },
    {
      method: "POST",
      pattern: /^\/v1\/sessions\/([^/]+)\/team$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.setTeamMode(decodeParam(params[0]), body) })
    },
    {
      method: 'POST', pattern: /^\/v1\/sessions\/([^/]+)\/fork$/, bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.forkSession(decodeParam(params[0]), body) })
    },
    {
      method: 'GET', pattern: /^\/v1\/sessions\/([^/]+)\/feedback$/,
      handler: async ({ params }) => ({ body: await service.messageFeedback(decodeParam(params[0])) })
    },
    {
      method: 'POST', pattern: /^\/v1\/sessions\/([^/]+)\/feedback$/, bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.messageFeedback(decodeParam(params[0]), body) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/models$/,
      handler: async () => ({ body: await service.models() })
    },
    {
      // Foreground presence: decides which surface owns a pending prompt.
      method: "POST",
      pattern: /^\/v1\/presence$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: ({ body, device }) => ({ body: service.setPresence(device.deviceId, body) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/approvals$/,
      handler: async () => ({ body: await service.approvals() })
    },
    {
      method: "POST",
      pattern: /^\/v1\/approvals\/([^/]+)$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.answerApproval(decodeParam(params[0]), body) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/questions$/,
      handler: async () => ({ body: await service.questions() })
    },
    {
      method: "POST",
      pattern: /^\/v1\/questions\/([^/]+)$/,
      bodyLimit: SMALL_BODY_LIMIT,
      handler: async ({ params, body }) => ({ body: await service.answerQuestion(decodeParam(params[0]), body) })
    },
    {
      method: "GET",
      pattern: /^\/v1\/devices$/,
      handler: ({ device }) => ({ body: { items: service.devicesPayload(device.deviceId) } })
    },
    {
      method: "DELETE",
      pattern: /^\/v1\/devices\/([^/]+)$/,
      handler: async ({ params, device }) => {
        const target = decodeParam(params[0]);
        const result = await service.revokeDevice(target);
        if (target === device.deviceId) rateLimiter.reset(target);
        return { body: result };
      }
    }
  ];

  // Optional reverse proxy to a host-local web UI (the WorkBuddy dashboard). It
  // answers the request itself, including streaming bodies, so the handler stays
  // a pass-through and the router serializes nothing.
  const panel = options.panel;
  if (panel !== undefined && panel !== null) {
    routes.push({
      method: "*",
      pattern: /^\/v1\/panel\/([^/]+)(\/.*)?$/,
      pathToken: true,
      handler: async ({ req, res, params, url, ip }) =>
        panel.handle({
          req,
          res,
          rest: params[1] ?? "/",
          search: url.search,
          prefix: "/v1/panel/" + params[0],
          ip
        })
    });
  }

  const attachmentsRoot = options.attachmentsRoot;

  function sniffImageType(buffer) {
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "image/png";
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
    if (buffer.length >= 6 && buffer.toString("ascii", 0, 6).startsWith("GIF8")) return "image/gif";
    if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    return "application/octet-stream";
  }

  /** GET /v1/attachments/:id — serves a DSH attachment object to a paired device. */
  async function handleAttachment({ params, res }) {
    const raw = decodeParam(params[0] ?? "");
    const match = /^sha256:([a-f0-9]{64})$/.exec(raw);
    if (match === null) throw apiError("invalid-argument", "attachmentId must be sha256:<hex>");
    if (typeof attachmentsRoot !== "string" || attachmentsRoot.length === 0) {
      throw apiError("internal", "attachment storage is not configured");
    }
    const hex = match[1];
    let buffer;
    try {
      buffer = await readFile(join(attachmentsRoot, hex.slice(0, 2), hex));
    } catch {
      throw apiError("not-found", "attachment not found");
    }
    const type = sniffImageType(buffer);
    res.writeHead(200, {
      "content-type": type,
      "content-length": String(buffer.length),
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff"
    });
    res.end(buffer);
    return null;
  }

  async function handle(req, res) {
    const startedAt = now();
    setCommonHeaders(res);
    setCorsHeaders(res);
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "OPTIONS") {
        res.statusCode = 204;
        res.end();
        return;
      }
      const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
      let selected = null;
      let pathMatched = false;
      for (const route of routes) {
        const match = route.pattern.exec(pathname);
        if (match === null) continue;
        pathMatched = true;
        if (route.method === req.method || route.method === "*") {
          selected = { route, params: match.slice(1) };
          break;
        }
      }
      if (selected === null) {
        throw pathMatched
          ? new ApiError(405, "invalid-argument", "method " + String(req.method) + " is not allowed on " + pathname)
          : new ApiError(404, "invalid-argument", "unknown endpoint " + pathname);
      }
      const { route, params } = selected;
      // Host-only routes: a tunnel connects from 127.0.0.1, so the socket address
      // is not enough. Require a loopback/LAN Host header as well, otherwise the
      // pairing page (and the code it prints) would be readable through the tunnel.
      if (route.loopback === true &&
          (!isLoopbackAddress(req.socket?.remoteAddress) || !isLocalHostHeader(req.headers.host))) {
        throw new ApiError(403, "unauthorized", "the pairing page is only available on the host (loopback)");
      }
      // 加密通道的两个入口：鉴权靠 x-dsh-session（不是 bearer token），
      // 真实请求在密文里，路由由它们自己的 handler 解析。
      if (route.sessionAuth === true) {
        const result = await route.handler({ req, res, ip: clientIp(req) });
        if (result !== null && result !== undefined) {
          sendJson(res, result.status ?? 200, result.body ?? {}, result.headers);
        }
        return;
      }
      let device = null;
      if (route.public !== true) {
        const sessionHeader = req.headers["x-dsh-session"];
        const session = typeof sessionHeader === "string" && sessionHeader.length > 0 && e2eSessions !== null
          ? e2eSessions.get(sessionHeader)
          : null;
        if (session !== null) {
          const record = devices.keyRecord(session.deviceId);
          if (record === null) {
            e2eSessions.dropDevice(session.deviceId);
            throw apiError("unauthorized", "device revoked");
          }
          device = record;
          req.dshSession = session;
        } else {
          if (typeof sessionHeader === "string" && sessionHeader.length > 0) {
            throw apiError("unauthorized", "unknown or expired session");
          }
          const queryToken = route.queryToken === true ? url.searchParams.get("token") : null;
          // The panel proxy carries the token in the path: the proxied page cannot
          // add an Authorization header to the requests it makes itself.
          const pathToken = route.pathToken === true && typeof params[0] === "string" ? decodeParam(params[0]) : null;
          const token = bearerToken(req) ??
            (queryToken !== null && queryToken.length > 0 ? queryToken : null) ??
            (pathToken !== null && pathToken.length > 0 ? pathToken : null);
          device = token === null ? null : devices.authenticate(token);
          if (device === null) throw apiError("unauthorized", "missing or invalid device token");
          // 旧版 App（明文 bearer token）继续可用；新版 App 一律走 /v1/e2e，
          // 不会降级到明文（见 app 的 client.ts）。
        }
        const limit = rateLimiter.check(device.deviceId);
        if (!limit.allowed) {
          throw apiError("rate-limited", "request rate limit exceeded", undefined, { retryAfterMs: limit.retryAfterMs });
        }
      }
      if (route.bodyLimit !== undefined) {
        req.dshBody = await readJsonBody(req, route.bodyLimit);
      }
      const result = await route.handler({
        req,
        res,
        url,
        params,
        query: url.searchParams,
        body: req.dshBody ?? {},
        device,
        ip: clientIp(req)
      });
      if (result === null || result === undefined) {
        logger?.debug?.("dsh-remote: " + req.method + " " + pathname + " streamed");
        return;
      }
      const status = result.status ?? 200;
      if (result.html !== undefined) {
        sendHtml(res, status, result.html, result.headers);
      } else {
        sendJson(res, status, result.body ?? {}, result.headers);
      }
      logger?.debug?.("dsh-remote: " + req.method + " " + pathname + " " + status + " (" + (now() - startedAt) + "ms)");
    } catch (error) {
      if (res.headersSent) {
        logger?.warn?.("dsh-remote: " + (req.method ?? "?") + " " + (req.url ?? "?") + " failed after headers: " + (error?.message ?? error));
        res.destroy?.();
        return;
      }
      if (!(error instanceof ApiError)) {
        logger?.warn?.("dsh-remote: " + (req.method ?? "?") + " " + (req.url ?? "?") + " failed: " + (error?.stack ?? error));
      }
      // 4xx from the phone is the only clue we get for "the app said download
      // failed": keep a small on-disk log so the exact request can be replayed.
      try {
        if (errorLog !== undefined) {
          const status = error instanceof ApiError ? error.status : 500;
          if (status >= 400) {
            const line = new Date().toISOString() + "\t" + String(req.method) + "\t" + String(req.url) + "\t" +
              status + "\t" + String(error?.code ?? "") + "\t" + String(error?.message ?? error) + "\n";
            appendFileSync(errorLog, line);
          }
        }
      } catch {
        // Diagnostics must never change the response.
      }
      sendError(res, error);
      const normalized = error instanceof ApiError ? error.status : 500;
      if (normalized === 413) respondAndDrop(res, req);
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res);
  });
  server.on("clientError", (error, socket) => {
    logger?.debug?.("dsh-remote: client error: " + error.message);
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  return {
    server,
    rateLimiter,
    pairLimiter,
    routes,
    /**
     * Bind the listener and resolve with the actual address (port 0 resolves to
     * the kernel-assigned port).
     */
    async listen() {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(config.port, config.host);
      });
      return server.address();
    },
    async close() {
      if (!server.listening) return;
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  };
}
