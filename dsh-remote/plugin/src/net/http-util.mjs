/**
 * HTTP plumbing shared by the routes: JSON responses, body limits, loopback
 * detection. Every response is Cache-Control: no-store (devices hold bearer
 * tokens; nothing about this API may be cached).
 */
import { gzipSync } from "node:zlib";
import { ApiError } from "./errors.mjs";

/** Content type used by every JSON response. */
export const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

/** Below this a gzip frame costs more than it saves. */
const MIN_GZIP_BYTES = 1024;

/**
 * Security headers that apply to every response, including errors and SSE.
 * @param {import("node:http").ServerResponse} res
 */
export function setCommonHeaders(res) {
  if (res.headersSent) return;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 * @param {Record<string, string|number|string[]>} [extraHeaders]
 */
export function sendJson(res, status, payload, extraHeaders) {
  if (res.writableEnded || res.destroyed) return;
  let body = Buffer.from(JSON.stringify(payload), "utf8");
  setCommonHeaders(res);
  // Session history is the big one: a 100-message page is ~350 KB of JSON and
  // ~35 KB gzipped. Over a Tailscale relay or a tunnel that is the difference
  // between "loading feels broken" and "instant".
  const acceptEncoding = String(res.req?.headers?.["accept-encoding"] ?? "");
  if (body.length >= MIN_GZIP_BYTES && /\bgzip\b/i.test(acceptEncoding)) {
    body = gzipSync(body, { level: 6 });
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
  }
  res.setHeader("Content-Type", JSON_CONTENT_TYPE);
  res.setHeader("Content-Length", String(body.length));
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (value !== undefined) res.setHeader(name, value);
    }
  }
  res.statusCode = status;
  res.end(body);
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {string} html
 */
export function sendHtml(res, status, html, extraHeaders) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(html, "utf8");
  setCommonHeaders(res);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Length", String(body.length));
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-inline'");
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (value !== undefined) res.setHeader(name, value);
    }
  }
  res.statusCode = status;
  res.end(body);
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {unknown} error
 */
export function sendError(res, error) {
  const normalized = normalize(error);
  const headers = normalized.status === 429 && normalized.retryAfterMs !== undefined
    ? { "Retry-After": String(Math.max(1, Math.ceil(normalized.retryAfterMs / 1000))) }
    : undefined;
  sendJson(res, normalized.status, {
    error: {
      code: normalized.code,
      message: normalized.message,
      ...(normalized.details === undefined ? {} : { details: normalized.details })
    }
  }, headers);
}

function normalize(error) {
  if (error instanceof ApiError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs })
    };
  }
  return { status: 500, code: "internal", message: "internal error" };
}

/**
 * Read the request body up to a hard byte limit.
 * @param {import("node:http").IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
export async function readBody(req, limit) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    throw new ApiError(413, "invalid-argument", "request body exceeds " + limit + " bytes");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw new ApiError(413, "invalid-argument", "request body exceeds " + limit + " bytes");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Read a JSON object body. An empty body means {}.
 * @param {import("node:http").IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<Record<string, unknown>>}
 */
export async function readJsonBody(req, limit) {
  const raw = await readBody(req, limit);
  if (raw.length === 0) return {};
  let value;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ApiError(400, "invalid-argument", "request body is not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "invalid-argument", "request body must be a JSON object");
  }
  return value;
}

/**
 * Host header of a request that really came from this machine.
 *
 * A tunnel (Cloudflare quick tunnel, frp, a reverse proxy) connects to us from
 * 127.0.0.1, so `isLoopbackAddress` alone would treat the whole internet as the
 * desktop. The original `Host` header survives the hop, which is why the
 * host-only routes also require a loopback/LAN hostname here.
 *
 * @param {string|undefined} hostHeader
 * @returns {boolean}
 */
export function isLocalHostHeader(hostHeader) {
  if (typeof hostHeader !== "string" || hostHeader.length === 0) return false;
  // Strip the port; IPv6 literals look like "[::1]:8790".
  let host = hostHeader.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end === -1) return false;
    host = host.slice(1, end);
  } else {
    const colon = host.lastIndexOf(":");
    if (colon !== -1 && host.indexOf(":") === colon) host = host.slice(0, colon);
  }
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (host.startsWith("127.")) return true;
  if (host.startsWith("192.168.") || host.startsWith("10.")) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

/**
 * Whether a socket address is loopback. Handles IPv4, IPv6, and IPv4-mapped
 * IPv6 forms the way Node reports them.
 * @param {string|undefined} address
 * @returns {boolean}
 */
export function isLoopbackAddress(address) {
  if (typeof address !== "string") return false;
  const normalized = address.toLowerCase().replace(/^::ffff:/, "");
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
  if (normalized.startsWith("127.")) return true;
  return false;
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @returns {string}
 */
export function clientIp(req) {
  const address = req.socket?.remoteAddress;
  return typeof address === "string" ? address : "unknown";
}

/**
 * End the response, then drop the request stream so an oversized upload stops
 * occupying the socket.
 * @param {import("node:http").ServerResponse} res
 * @param {import("node:http").IncomingMessage} req
 */
export function respondAndDrop(res, req) {
  if (res.writableEnded || res.destroyed) return;
  res.once("finish", () => {
    if (!req.destroyed) req.destroy();
  });
}
