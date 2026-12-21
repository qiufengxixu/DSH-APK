import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DeviceStore } from "../src/auth/devices.mjs";
import { createRemoteRuntime } from "../src/net/app.mjs";
import { SILENT_LOGGER } from "./helpers/fake-bridge.mjs";
import { b64uEncode, newKeyPair } from "../src/crypto/box.mjs";

test("DeviceStore.rename keeps the new name on disk and rejects empty or unknown devices", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-remote-rename-"));
  try {
    const filePath = join(dir, "devices.json");
    const store = new DeviceStore({ filePath, now: () => 1000 });
    await store.load();
    const paired = await store.pair({ name: "Pixel", platform: "android" });
    const renamed = await store.rename(paired.device.deviceId, "  书房手机  ");
    assert.equal(renamed.name, "书房手机");
    assert.equal(store.list()[0].name, "书房手机");
    assert.equal(await store.rename(paired.device.deviceId, "   "), null);
    assert.equal(await store.rename("missing-device", "x"), null);
    assert.equal(store.list()[0].name, "书房手机");
    const saved = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(saved.devices[0].name, "书房手机");
    const reloaded = new DeviceStore({ filePath, now: () => 1000 });
    await reloaded.load();
    assert.equal(reloaded.list()[0].name, "书房手机");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function callRoute(route, options) {
  const { method = "POST", body, headers = {} } = options ?? {};
  return new Promise((resolve) => {
    const request = new Readable({ read() {} });
    request.method = method;
    request.headers = { "content-type": "application/json", ...headers };
    if (body !== undefined) request.push(typeof body === "string" ? body : JSON.stringify(body));
    request.push(null);
    let status = 0;
    const response = {
      writeHead(code) { status = code; },
      end(text) {
        let parsed = null;
        try { parsed = JSON.parse(text ?? "{}"); } catch { parsed = null; }
        resolve({ status, body: parsed });
      },
    };
    void route.handler(request, response);
  });
}

test("the settings route renames a paired device and validates its input", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "dsh-remote-rename-route-"));
  const routes = [];
  const fakeCtx = {
    inject(names, callback) {
      callback({
        effect(fn) { fn(); },
        webServer: { register(route) { routes.push(route); return () => {}; } },
      });
    },
  };
  const runtime = await createRemoteRuntime({
    rawConfig: { port: 0, dataDir, logLevel: "silent" },
    ctx: fakeCtx,
    logger: SILENT_LOGGER,
  });
  try {
    const route = routes.find((item) => item.path === "/dsh-remote/device");
    assert.ok(route, "the device route is registered");
    assert.ok(routes.some((item) => item.path === "/dsh-remote/state"));
    const paired = await runtime.devices.pair({ name: "Pixel", platform: "android" });

    const renamed = await callRoute(route, { body: { deviceId: paired.device.deviceId, name: "书房手机" } });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.device.name, "书房手机");
    assert.equal(runtime.devices.list()[0].name, "书房手机");

    const missing = await callRoute(route, { body: { deviceId: "nope", name: "x" } });
    assert.equal(missing.status, 404);
    const empty = await callRoute(route, { body: { deviceId: paired.device.deviceId, name: "  " } });
    assert.equal(empty.status, 400);
    const noId = await callRoute(route, { body: { name: "x" } });
    assert.equal(noId.status, 400);
    const wrongMethod = await callRoute(route, { method: "GET" });
    assert.equal(wrongMethod.status, 405);
    const plainText = await callRoute(route, {
      body: JSON.stringify({ deviceId: paired.device.deviceId, name: "x" }),
      headers: { "content-type": "text/plain" },
    });
    assert.equal(plainText.status, 415);
    const badJson = await callRoute(route, { body: "{" });
    assert.equal(badJson.status, 400);
  } finally {
    await runtime.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the pairing requests route lists only verified pending requests", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "dsh-remote-pair-requests-"));
  const routes = [];
  const fakeCtx = {
    inject(names, callback) {
      callback({
        effect(fn) { fn(); },
        webServer: { register(route) { routes.push(route); return () => {}; } },
      });
    },
  };
  const runtime = await createRemoteRuntime({
    rawConfig: { port: 0, dataDir, logLevel: "silent" },
    ctx: fakeCtx,
    logger: SILENT_LOGGER,
  });
  try {
    const route = routes.find((item) => item.path === "/dsh-remote/pair-requests");
    assert.ok(route, "the pairing-requests route is registered");
    const empty = await callRoute(route, { method: "GET" });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.items, []);
    const started = runtime.pairingRequests.start({
      pubKey: b64uEncode(newKeyPair().publicKey),
      deviceName: "Pixel 9",
      platform: "android",
      ip: "192.168.1.9"
    });
    runtime.pairingRequests.verify(
      runtime.pairingRequests.get(started.requestId),
      runtime.pairing.snapshot().code
    );
    const listed = await callRoute(route, { method: "GET" });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.items.length, 1);
    assert.equal(listed.body.items[0].deviceName, "Pixel 9");
    assert.equal(listed.body.items[0].verificationCode, started.verificationCode);
    assert.equal(listed.body.items[0].ip, "192.168.1.9");
    const wrongMethod = await callRoute(route, { method: "POST" });
    assert.equal(wrongMethod.status, 405);
  } finally {
    await runtime.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
