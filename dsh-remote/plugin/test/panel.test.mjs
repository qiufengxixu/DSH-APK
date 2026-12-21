import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import vm from "node:vm";
import { injectPanelShim, panelShimSource, createPanelProxy } from "../src/net/panel.mjs";
import { pairDevice, startHarness } from "./helpers/harness.mjs";

/** Start a fake dashboard (the WorkBuddy wb-proxy stand-in). */
async function startUpstream() {
  const seen = [];
  const server = createServer((req, res) => {
    // The plugin probes the dashboard once at startup; it must not show up in
    // the `seen` log that the proxying tests assert on.
    if (req.headers["x-dsh-remote-probe"] === "1") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("ok");
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method, url: req.url, body, headers: req.headers });
      if (req.url === "/" || req.url.startsWith("/dashboard")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
        res.end('<!doctype html><html><head><meta charset="utf-8"><title>看板</title></head><body>dashboard</body></html>');
        return;
      }
      if (req.url.startsWith("/panel/status")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ authenticated: false, url: req.url }));
        return;
      }
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/dashboard?tab=logs", "content-type": "text/plain" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(req.method + " " + req.url + " " + body);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    baseUrl: "http://127.0.0.1:" + port,
    seen,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

/** A port nobody listens on: bind, note it, close. */
async function closedPort() {
  const server = createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("the injected shim rewrites absolute paths and leaves everything else alone", async () => {
  const requested = [];
  const listeners = [];
  const window = {
    fetch: (url) => {
      requested.push("fetch:" + url);
      return Promise.resolve();
    },
    XMLHttpRequest: function XMLHttpRequest() {},
    EventSource: function EventSource(url) {
      requested.push("es:" + url);
    },
    open: (url) => {
      requested.push("open:" + url);
    }
  };
  window.XMLHttpRequest.prototype.open = function open(method, url) {
    requested.push("xhr:" + url);
  };
  const document = { addEventListener: (type, handler) => listeners.push([type, handler]) };
  const context = vm.createContext({ window, document, JSON });
  vm.runInContext(panelShimSource("/v1/panel/tok"), context);

  await window.fetch("/panel/status");
  await window.fetch("usage?realm=all");
  await window.fetch("//cdn.example/a.js");
  await window.fetch("/v1/panel/tok/panel/status");
  new window.EventSource("/events");
  new window.XMLHttpRequest().open("GET", "/x");
  window.open("/dashboard?tab=logs");
  const click = listeners.find(([type]) => type === "click")[1];
  const anchor = {
    tagName: "A",
    getAttribute: () => "/settings",
    setAttribute: (name, value) => {
      anchor[name] = value;
    },
    parentNode: null
  };
  click({ target: anchor });

  assert.deepEqual(requested, [
    "fetch:/v1/panel/tok/panel/status",
    "fetch:usage?realm=all",
    "fetch://cdn.example/a.js",
    "fetch:/v1/panel/tok/panel/status",
    "es:/v1/panel/tok/events",
    "xhr:/v1/panel/tok/x",
    "open:/v1/panel/tok/dashboard?tab=logs"
  ]);
  assert.equal(anchor.href, "/v1/panel/tok/settings");
});

test("injectPanelShim puts the shim right after the charset declaration", () => {
  const html = '<!doctype html><html><head><meta charset="utf-8"><title>x</title></head><body></body></html>';
  const injected = injectPanelShim(html, "/v1/panel/tok");
  assert.ok(injected.startsWith('<!doctype html><html><head><meta charset="utf-8"><script>'));
  assert.ok(injected.includes('"/v1/panel/tok"'));
  assert.equal(injectPanelShim("<html><body>no head</body></html>", "/p").startsWith("<script>"), true);
});

test("GET /v1/panel/<token>/ proxies the page and injects the shim", async () => {
  const upstream = await startUpstream();
  const harness = await startHarness({ config: { panelUrl: upstream.baseUrl } });
  try {
    const paired = await pairDevice(harness);
    assert.equal(harness.runtime.panelUrl, upstream.baseUrl);
    const response = await fetch(harness.baseUrl + "/v1/panel/" + paired.token + "/");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    const html = await response.text();
    assert.ok(html.includes("dashboard"));
    assert.ok(html.includes("/v1/panel/" + paired.token));
    assert.equal(response.headers.get("content-length"), String(Buffer.byteLength(html)));
    assert.equal(upstream.seen[0].url, "/");
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("sub-requests keep their path and query, and JSON is passed through untouched", async () => {
  const upstream = await startUpstream();
  const harness = await startHarness({ config: { panelUrl: upstream.baseUrl } });
  try {
    const paired = await pairDevice(harness);
    const response = await fetch(harness.baseUrl + "/v1/panel/" + paired.token + "/panel/status?realm=all");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = await response.json();
    assert.equal(body.authenticated, false);
    assert.equal(body.url, "/panel/status?realm=all");
    assert.equal(upstream.seen[0].url, "/panel/status?realm=all");
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("POST bodies reach the upstream, and redirects stay inside the prefix", async () => {
  const upstream = await startUpstream();
  const harness = await startHarness({ config: { panelUrl: upstream.baseUrl } });
  try {
    const paired = await pairDevice(harness);
    const posted = await fetch(harness.baseUrl + "/v1/panel/" + paired.token + "/panel/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "secret" })
    });
    assert.equal(await posted.text(), 'POST /panel/login {"password":"secret"}');
    assert.equal(upstream.seen[0].headers["x-forwarded-for"] !== undefined, true);

    const redirect = await fetch(harness.baseUrl + "/v1/panel/" + paired.token + "/redirect", { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), "/v1/panel/" + paired.token + "/dashboard?tab=logs");
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("a bad token is rejected before anything reaches the upstream", async () => {
  const upstream = await startUpstream();
  const harness = await startHarness({ config: { panelUrl: upstream.baseUrl } });
  try {
    const response = await fetch(harness.baseUrl + "/v1/panel/not-a-token/");
    assert.equal(response.status, 401);
    assert.equal(upstream.seen.length, 0);
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("a dead upstream answers with a readable page instead of protocol JSON", async () => {
  const port = await closedPort();
  const harness = await startHarness({ config: { panelUrl: "http://127.0.0.1:" + port } });
  try {
    const paired = await pairDevice(harness);
    const response = await fetch(harness.baseUrl + "/v1/panel/" + paired.token + "/", {
      headers: { accept: "text/html" }
    });
    assert.equal(response.status, 502);
    const html = await response.text();
    assert.match(html, /WorkBuddy 看板没有响应/);
    assert.match(html, /start-wb-proxy\.bat/);
  } finally {
    await harness.close();
  }
});

test("the panels capability follows the configuration", async () => {
  const upstream = await startUpstream();
  const enabled = await startHarness({ config: { panelUrl: upstream.baseUrl } });
  const disabled = await startHarness({ config: { panelUrl: "" } });
  try {
    const paired = await pairDevice(enabled);
    const host = await fetch(enabled.baseUrl + "/v1/host", { headers: { authorization: "Bearer " + paired.token } });
    const body = await host.json();
    assert.equal(body.capabilities.panels, true);
    assert.equal(disabled.runtime.panelUrl, undefined);
    assert.equal(disabled.runtime.service.hostDescriptor().capabilities.panels, false);
    const routes = disabled.runtime.http.routes.filter((route) => String(route.pattern).includes("v1/panel"));
    assert.equal(routes.length, 0);
  } finally {
    await enabled.close();
    await disabled.close();
    await upstream.close();
  }
});

test("createPanelProxy reports its upstream and normalizes the base URL", () => {
  const proxy = createPanelProxy({ baseUrl: "http://127.0.0.1:8788/" });
  assert.equal(proxy.baseUrl, "http://127.0.0.1:8788");
  assert.equal(proxy.timeoutMs, 20000);
  assert.equal(typeof proxy.handle, "function");
});

test("reachable() stays unknown until something answers", async () => {
  const port = await closedPort();
  const proxy = createPanelProxy({ baseUrl: "http://127.0.0.1:" + port, probeTimeoutMs: 300 });
  assert.equal(proxy.reachable(), undefined);
  assert.equal(await proxy.probe(), false);
  assert.equal(proxy.reachable(), false);
});

test("a plain DSH host (nothing on 8788) does not advertise the panel", async () => {
  // The friend's case: official DSH, no wb-proxy, so port 8788 is simply closed.
  const port = await closedPort();
  const harness = await startHarness({ config: { panelUrl: "http://127.0.0.1:" + port } });
  try {
    assert.equal(await harness.runtime.service.panelProxy.probe(), false);
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.panels, false);
    const paired = await pairDevice(harness);
    const host = await fetch(harness.baseUrl + "/v1/host", {
      headers: { authorization: "Bearer " + paired.token }
    });
    assert.equal((await host.json()).capabilities.panels, false, "the app hides its card on this flag");
  } finally {
    await harness.close();
  }
});

test("a dashboard that answers keeps the panel advertised", async () => {
  const upstream = await startUpstream();
  const harness = await startHarness({ config: { panelUrl: upstream.baseUrl } });
  try {
    assert.equal(await harness.runtime.service.panelProxy.probe(), true);
    assert.equal(harness.runtime.service.panelProxy.reachable(), true);
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.panels, true);
  } finally {
    await harness.close();
    await upstream.close();
  }
});
