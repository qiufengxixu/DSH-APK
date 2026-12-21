/**
 * Reverse proxy for a host-local web UI (the WorkBuddy dashboard on
 * 127.0.0.1:8788) so a paired phone can open it in a browser through the plugin
 * listener instead of the host's loopback.
 *
 * The upstream page builds its API calls from root-absolute paths
 * (`fetch('/panel/status')`, `window.open('/dashboard?tab=logs')`). Proxied under
 * `/v1/panel/<token>` those would resolve against the plugin listener and 404,
 * so HTML responses get a small shim injected that re-prefixes them. Relative
 * URLs (`'usage'`) already resolve under the prefix and are left alone.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/** Request headers that must not reach the upstream. */
const REQUEST_DROP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  // Ask upstream for an uncompressed body: HTML is rewritten below, and a gzip
  // stream would have to be buffered and inflated first.
  "accept-encoding"
]);

/** Response headers the proxy owns itself. */
const RESPONSE_DROP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "trailer",
  "upgrade"
]);

/** A dashboard this big is a broken response, not a page. */
const MAX_HTML_BYTES = 8 * 1024 * 1024;

const DEFAULT_TIMEOUT_MS = 20000;

/** A reachability probe is a liveness check, not a page load. */
const PROBE_TIMEOUT_MS = 2500;

/** Trim trailing slashes so prefix building stays predictable. */
function normalizeBaseUrl(value) {
  const parsed = new URL(String(value));
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
}

/** Minimal HTML escaping for text spliced into the error page. */
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Source of the in-page shim. Kept dependency-free: it runs before the
 * dashboard's own scripts and only rewrites request targets, never responses.
 * @param {string} prefix e.g. "/v1/panel/<token>"
 */
export function panelShimSource(prefix) {
  return (
    "(function(){" +
    "var P=" + JSON.stringify(prefix) + ";" +
    "function fix(u){" +
    "if(typeof u!=='string'){return u}" +
    "if(u.charAt(0)!=='/'||u.charAt(1)==='/'){return u}" +
    "if(u.slice(0,P.length)===P){return u}" +
    "return P+u" +
    "}" +
    "var f0=window.fetch;" +
    "if(typeof f0==='function'){window.fetch=function(i,o){return typeof i==='string'?f0.call(this,fix(i),o):f0.call(this,i,o)}}" +
    "var x0=window.XMLHttpRequest&&window.XMLHttpRequest.prototype.open;" +
    "if(typeof x0==='function'){window.XMLHttpRequest.prototype.open=function(m,u){" +
    "if(arguments.length>1){arguments[1]=fix(u)}return x0.apply(this,arguments)}}" +
    "var E=window.EventSource;" +
    "if(typeof E==='function'){var W=function(u,c){return new E(fix(u),c)};W.prototype=E.prototype;window.EventSource=W}" +
    "var w0=window.open;" +
    "if(typeof w0==='function'){window.open=function(u){" +
    "if(typeof u==='string'){arguments[0]=fix(u)}return w0.apply(window,arguments)}}" +
    "document.addEventListener('click',function(e){" +
    "for(var n=e.target;n&&n.getAttribute;n=n.parentNode){" +
    "var h=n.tagName==='A'?n.getAttribute('href'):null;" +
    "if(h){n.setAttribute('href',fix(h));break}}},true);" +
    "document.addEventListener('submit',function(e){" +
    "var a=e.target&&e.target.getAttribute?e.target.getAttribute('action'):null;" +
    "if(a){e.target.setAttribute('action',fix(a))}},true);" +
    "})();"
  );
}

/**
 * Insert the shim right after the charset declaration so the page keeps its
 * encoding sniffing, then after <head>, then at the very front.
 * @param {string} html
 * @param {string} prefix
 */
export function injectPanelShim(html, prefix) {
  const tag = "<script>" + panelShimSource(prefix) + "</script>";
  const charset = /<meta[^>]*charset[^>]*>/i.exec(html);
  if (charset !== null) {
    const at = charset.index + charset[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  const head = /<head[^>]*>/i.exec(html);
  if (head !== null) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  return tag + html;
}

/**
 * Copy headers up to the upstream, minus the ones the proxy owns.
 * @param {import("node:http").IncomingMessage} req
 * @param {string} ip
 */
function forwardHeaders(req, ip) {
  const out = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (REQUEST_DROP.has(name)) continue;
    out[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  const previous = typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"] : "";
  out["x-forwarded-for"] = previous.length > 0 ? previous + ", " + ip : ip;
  out["x-forwarded-proto"] = "http";
  if (typeof req.headers.host === "string") out["x-forwarded-host"] = req.headers.host;
  return out;
}

/**
 * Response headers as a plain object, collapsing repeats into arrays.
 * @param {import("node:http").IncomingMessage} upstreamRes
 * @param {{dropLength?: boolean}} [options]
 */
function responseHeaders(upstreamRes, options) {
  const dropLength = options?.dropLength === true;
  /** @type {Record<string, string|string[]>} */
  const out = {};
  const raw = upstreamRes.rawHeaders;
  for (let index = 0; index < raw.length; index += 2) {
    const name = raw[index].toLowerCase();
    const value = raw[index + 1];
    if (RESPONSE_DROP.has(name)) continue;
    if (dropLength && (name === "content-length" || name === "content-encoding")) continue;
    const existing = out[name];
    if (existing === undefined) out[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[name] = [existing, value];
  }
  return out;
}

/**
 * Read a stream into a buffer, refusing bodies above `limit`.
 * @param {AsyncIterable<Buffer>} stream
 * @param {number} limit
 */
async function readLimited(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error("upstream page exceeds " + limit + " bytes");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * @param {{baseUrl: string, logger?: object, timeoutMs?: number}} options
 */
export function createPanelProxy(options) {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const logger = options.logger;
  // Whether anything ever answered at baseUrl. The app offers the "host web UI"
  // card only when this is true, so a host that runs no dashboard (a plain DSH
  // install, where 8788 is simply closed) must not advertise it.
  let lastOkAt = 0;
  let lastFailAt = 0;

  /**
   * One cheap GET at the upstream root. Never throws: a closed port is the
   * expected answer, not an error.
   * @returns {Promise<boolean>}
   */
  function probe() {
    return new Promise((resolve) => {
      let settled = false;
      let target;
      try {
        target = new URL(baseUrl + "/");
      } catch {
        resolve(false);
        return;
      }
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) lastOkAt = Date.now();
        else lastFailAt = Date.now();
        resolve(ok);
      };
      const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: "GET",
        path: "/",
        headers: { accept: "text/html", "x-dsh-remote-probe": "1" }
      });
      const timer = setTimeout(() => {
        upstream.destroy();
        finish(false);
      }, probeTimeoutMs);
      upstream.once("response", (upstreamRes) => {
        // Any HTTP answer proves something is listening and speaking HTTP.
        upstreamRes.resume();
        finish((upstreamRes.statusCode ?? 0) < 500);
      });
      upstream.once("error", () => finish(false));
      upstream.end();
    });
  }

  /**
   * Proxy one request. Always answers itself, so the router returns null
   * instead of serializing a JSON payload.
   * @param {{req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse,
   *   rest: string, search?: string, prefix: string, ip?: string}} request
   * @returns {Promise<null>}
   */
  async function handle(request) {
    const { req, res, prefix } = request;
    const rest = request.rest.startsWith("/") ? request.rest : "/" + request.rest;
    const search = request.search ?? "";
    let target;
    try {
      target = new URL(baseUrl + rest + search);
    } catch {
      target = new URL(baseUrl + "/");
    }

    /**
     * Answer with the shared "upstream is not answering" page. A dead wb-proxy is
     * the normal case here (the desktop app is not running), so it gets a page a
     * human can read instead of protocol JSON.
     * @param {unknown} error
     */
    const fail = (error) => {
      const message = String(error?.message ?? error);
      lastFailAt = Date.now();
      logger?.warn?.("dsh-remote: panel proxy " + target.pathname + " failed: " + message);
      if (res.writableEnded || res.destroyed) return null;
      if (res.headersSent) {
        res.destroy?.();
        return null;
      }
      const body = Buffer.from(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
        "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
        "<title>WorkBuddy 看板没有响应</title></head>" +
        "<body style=\"font-family:system-ui,-apple-system,sans-serif;margin:0;padding:24px;" +
        "background:#efebe0;color:#1f1e1b;line-height:1.6\">" +
        "<h1 style=\"font-size:18px;margin:0 0 12px\">WorkBuddy 看板没有响应</h1>" +
        "<p style=\"margin:0 0 12px\">插件把看板反代到 <code>" + escapeHtml(baseUrl) + "</code>，" +
        "但这次请求失败了：</p>" +
        "<pre style=\"white-space:pre-wrap;background:#fff;border:1px solid #d5cfbc;border-radius:8px;" +
        "padding:10px;margin:0 0 12px;font-size:12px\">" + escapeHtml(message) + "</pre>" +
        "<p style=\"margin:0\">确认电脑上的 wb-proxy 正在运行（start-wb-proxy.bat）。" +
        "如果它换了地址，在 cordis 补丁里设置 <code>panelUrl</code>。</p>" +
        "</body></html>",
        "utf8"
      );
      res.writeHead(502, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(body.length),
        "cache-control": "no-store"
      });
      res.end(body);
      return null;
    };

    const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path: target.pathname + target.search,
      headers: forwardHeaders(req, request.ip ?? "unknown")
    });
    // Destroying the upstream is what surfaces a timeout as an error we can map.
    upstream.setTimeout(timeoutMs, () => {
      upstream.destroy(new Error("upstream timed out after " + timeoutMs + "ms"));
    });
    const dropUpstream = () => upstream.destroy();
    req.once("aborted", dropUpstream);
    res.once("close", dropUpstream);
    req.pipe(upstream);

    const first = await new Promise((resolve) => {
      upstream.once("response", (upstreamRes) => resolve({ upstreamRes }));
      upstream.once("error", (error) => resolve({ error }));
    });
    if (first.error !== undefined) return fail(first.error);
    lastOkAt = Date.now();
    const upstreamRes = first.upstreamRes;

    const contentType = String(upstreamRes.headers["content-type"] ?? "");
    const charset = /charset=([^;]+)/i.exec(contentType);
    const utf8 = charset === null || /utf-?8/i.test(charset[1]);
    if (!(/^text\/html\b/i.test(contentType) && utf8)) {
      const headers = responseHeaders(upstreamRes);
      const location = headers.location;
      if (typeof location === "string" && location.startsWith("/") && !location.startsWith("//")) {
        headers.location = prefix + location;
      }
      res.writeHead(upstreamRes.statusCode ?? 502, headers);
      upstreamRes.on("error", () => res.destroy?.());
      upstreamRes.pipe(res);
      return null;
    }

    // Buffer, rewrite, then answer: the body length changes, so the page cannot
    // be streamed through.
    let html;
    try {
      html = (await readLimited(upstreamRes, MAX_HTML_BYTES)).toString("utf8");
    } catch (error) {
      return fail(error);
    }
    const body = Buffer.from(injectPanelShim(html, prefix), "utf8");
    const headers = responseHeaders(upstreamRes, { dropLength: true });
    headers["content-length"] = String(body.length);
    if (res.writableEnded || res.destroyed) return null;
    res.writeHead(upstreamRes.statusCode ?? 200, headers);
    res.end(body);
    return null;
  }

  /**
   * The dashboard's two public status JSONs (`/health`, `/panel/status`),
   * fetched host-side so the phone can read them through the encrypted channel
   * (the browser proxy under /v1/panel/<token> cannot be used for that).
   * Returns null for whichever one did not answer.
   */
  function fetchStatusJson(path) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve(value);
      };
      let target;
      try {
        target = new URL(baseUrl + path);
      } catch {
        resolve(null);
        return;
      }
      timer = setTimeout(() => finish(null), timeoutMs);
      const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: "GET",
        path: target.pathname + target.search,
        headers: { accept: "application/json" }
      }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
            finish(null);
            return;
          }
          try {
            finish(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            finish(null);
          }
        });
        response.on("error", () => finish(null));
      });
      upstream.on("error", () => finish(null));
      upstream.end();
    });
  }

  async function summary() {
    const [health, status] = await Promise.all([fetchStatusJson("/health"), fetchStatusJson("/panel/status")]);
    return { health, status };
  }

  return {
    handle,
    baseUrl,
    timeoutMs,
    probe,
    summary,
    /**
     * True/false once anything answered (probe, page or 502), undefined before
     * the first attempt. The capability flag follows this.
     */
    reachable() {
      if (lastOkAt === 0 && lastFailAt === 0) return undefined;
      return lastOkAt > lastFailAt;
    },
    /**
     * True once anything ever answered at baseUrl. The WorkBuddy card uses
     * this to stay visible when a dashboard that used to run is stopped, while
     * still staying hidden on a plain DSH host that never had one.
     */
    everReached() {
      return lastOkAt > 0;
    }
  };
}
