/**
 * Public entry (Cloudflare quick tunnel / externally provisioned URL).
 *
 * Covers the three things that can quietly break a phone outside the LAN:
 * the QR has to carry the public URL, `/pair` must stay host-only even though a
 * tunnel connects from 127.0.0.1, and the quick tunnel spawn has to pin http2.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLocalHostHeader } from "../src/net/http-util.mjs";
import { cloudflaredUrls, PublicTunnel, trimBaseUrl } from "../src/net/tunnel.mjs";
import { pairDevice, request, startHarness } from "./helpers/harness.mjs";

const interfaces = { WLAN: [{ address: "192.168.1.23", family: "IPv4", internal: false }] };
const silent = { debug() {}, info() {}, warn() {}, error() {} };

test("a static public URL becomes the QR target with the LAN as fallback", async (t) => {
  const harness = await startHarness({
    interfaces,
    config: { tunnel: "static", publicUrl: "https://dsh.example.com/" }
  });
  t.after(() => harness.close());

  const uri = new URL(harness.runtime.pairingUri());
  assert.equal(uri.searchParams.get("u"), "https://dsh.example.com");
  assert.equal(uri.searchParams.get("alt"), "http://192.168.1.23:" + harness.port);

  const state = harness.runtime.pairingState();
  assert.equal(state.publicUrl, "https://dsh.example.com");
  assert.equal(state.addresses[0].name, "public");
  assert.equal(state.tunnel.mode, "static");
  assert.equal(state.tunnel.status, "ready");

  const health = (await request(harness.baseUrl, "/v1/health")).body;
  assert.equal(health.publicUrl, "https://dsh.example.com");
  assert.equal(health.tunnel.mode, "static");

  const page = await request(harness.baseUrl, "/pair", { headers: { host: "127.0.0.1:" + harness.port } });
  assert.equal(page.status, 200);
  assert.ok(page.text.includes("https://dsh.example.com"));
  assert.ok(page.text.includes("公网入口"));
});

test("the pairing page stays host-only even when the request looks like loopback", async (t) => {
  const harness = await startHarness({ interfaces, config: { tunnel: "static", publicUrl: "https://dsh.example.com" } });
  t.after(() => harness.close());
  // fetch() refuses to set Host, so drive the socket directly: cloudflared/frp
  // connect from 127.0.0.1 but keep the public Host header.
  const tunneled = await rawGet(harness.port, "/pair", "dsh.example.com");
  assert.equal(tunneled.status, 403);
  assert.equal(tunneled.text.includes("配对码"), false);

  const local = await rawGet(harness.port, "/pair", "localhost:" + harness.port);
  assert.equal(local.status, 200);
});

/** GET with an explicit Host header (fetch forbids overriding it). */
function rawGet(port, path, host) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("isLocalHostHeader accepts loopback and RFC1918 hosts only", () => {
  for (const host of ["127.0.0.1:8790", "localhost:8790", "[::1]:8790", "192.168.1.5:8790", "10.0.0.4", "172.16.3.9:8790"]) {
    assert.equal(isLocalHostHeader(host), true, host);
  }
  for (const host of ["dsh.example.com", "abc.trycloudflare.com", "8.8.8.8:8790", "", undefined, "[2001:db8::1]:8790"]) {
    assert.equal(isLocalHostHeader(host), false, String(host));
  }
});

test("trimBaseUrl keeps the base and rejects query strings", () => {
  assert.equal(trimBaseUrl("https://a.example.com/"), "https://a.example.com");
  assert.equal(trimBaseUrl(" https://a.example.com/proxy/ "), "https://a.example.com/proxy");
  assert.equal(trimBaseUrl("ftp://a.example.com"), undefined);
  assert.equal(trimBaseUrl("https://a.example.com/?x=1"), "https://a.example.com");
  assert.equal(trimBaseUrl("not a url"), undefined);
});

test("cloudflared download order honours the override variable", () => {
  const urls = cloudflaredUrls({ DSH_REMOTE_CLOUDFLARED_URL: "https://mirror.example.com/cf.exe" }, "win32");
  assert.equal(urls[0], "https://mirror.example.com/cf.exe");
  assert.ok(urls.some((url) => url.includes("cloudflared-windows-amd64.exe")));
  assert.ok(cloudflaredUrls({}, "linux").some((url) => url.endsWith("cloudflared-linux-amd64")));
});

test("a quick tunnel is spawned with http2 and its hostname is picked up", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "dsh-remote-tunnel-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, "bin"), { recursive: true });
  // A fake binary that passes the size check: no download, no real cloudflared.
  await writeFile(join(dataDir, "bin", "cloudflared.exe"), Buffer.alloc(9 * 1024 * 1024));

  let seenArgs = null;
  const spawnImpl = (exe, args) => {
    seenArgs = { exe, args };
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      child.stderr.emit("data", "Starting metrics server on 127.0.0.1:20241/metrics\n");
      child.stderr.emit("data", "|  https://quiet-river-demo.trycloudflare.com  |\n");
    }, 1);
    return child;
  };

  const tunnel = new PublicTunnel({
    mode: "cloudflare",
    port: () => 8790,
    dataDir,
    logger: silent,
    env: { PATH: "" },
    spawnImpl,
    watchdogIntervalMs: 600000
  });
  t.after(() => tunnel.stop());

  const url = await tunnel.start();
  assert.equal(url, "https://quiet-river-demo.trycloudflare.com");
  assert.ok(seenArgs.args.includes("--protocol"));
  assert.ok(seenArgs.args.includes("http2"));
  assert.ok(seenArgs.args.some((arg) => arg === "http://127.0.0.1:8790"));
  assert.equal(tunnel.snapshot().status, "ready");
  assert.equal(tunnel.snapshot().url, url);
});

test("a static tunnel without a URL fails loudly instead of silently", async () => {
  const tunnel = new PublicTunnel({ mode: "static", port: () => 8790, dataDir: tmpdir(), logger: silent });
  assert.equal(await tunnel.start(), undefined);
  assert.equal(tunnel.snapshot().status, "error");
  assert.match(String(tunnel.snapshot().error), /publicUrl/);
});
