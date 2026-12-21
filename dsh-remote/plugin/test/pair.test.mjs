import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hashToken } from "../src/auth/tokens.mjs";
import { pairDevice, request, startHarness, startPairing } from "./helpers/harness.mjs";
import { PLUGIN_VERSION } from "./helpers/plugin-version.mjs";

async function withHarness(body) {
  const harness = await startHarness();
  try {
    return await body(harness);
  } finally {
    await harness.close();
  }
}

test("pairing needs the computer's confirmation before it hands out a token", async () => {
  await withHarness(async (harness) => {
    const code = harness.runtime.pairing.snapshot().code;
    const pairing = await startPairing(harness, { deviceName: "Pixel 9" });
    const verified = await request(harness.baseUrl, "/v1/pair/verify", {
      method: "POST",
      body: { requestId: pairing.requestId, data: pairing.sealToHost({ code }) }
    });
    assert.equal(verified.status, 200);
    assert.deepEqual(pairing.openFromHost(verified.body.data), { ok: true });
    // 配对码已校验，但还没有点「允许」：状态是 pending，拿不到 token。
    const pending = await request(harness.baseUrl, "/v1/pair/status", {
      method: "POST",
      body: { requestId: pairing.requestId, data: pairing.sealToHost({}) }
    });
    assert.equal(pending.status, 200);
    const pendingBody = pairing.openFromHost(pending.body.data);
    assert.equal(pendingBody.state, "pending");
    assert.equal("token" in pendingBody, false);
    assert.equal(harness.runtime.devices.size, 0);
    // 电脑端能看到这条请求和核对码。
    const listed = harness.runtime.pairingRequests.listPending();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].deviceName, "Pixel 9");
    assert.match(listed[0].verificationCode, /^\d{6}$/);
    // 允许之后才发 token。
    await harness.runtime.pairingRequests.approve(pairing.requestId, harness.runtime.devices);
    const approved = await request(harness.baseUrl, "/v1/pair/status", {
      method: "POST",
      body: { requestId: pairing.requestId, data: pairing.sealToHost({}) }
    });
    const approvedBody = pairing.openFromHost(approved.body.data);
    assert.equal(approvedBody.state, "approved");
    assert.match(approvedBody.token, /^[0-9a-f]{64}$/);
    assert.equal(approvedBody.protocol, 1);
    assert.match(approvedBody.deviceId, /^[0-9a-f-]{36}$/);
    const host = harness.runtime.service.pairingHostPayload();
    assert.equal(host.id, harness.runtime.hostState.hostId);
    assert.equal(host.platform, "win32");
    assert.equal(host.dshVersion, "0.2.2-rc.1");
    assert.equal(host.pluginVersion, PLUGIN_VERSION);
  });
});

test("a denied pairing request never mints a device", async () => {
  await withHarness(async (harness) => {
    const code = harness.runtime.pairing.snapshot().code;
    const pairing = await startPairing(harness);
    const verified = await request(harness.baseUrl, "/v1/pair/verify", {
      method: "POST",
      body: { requestId: pairing.requestId, data: pairing.sealToHost({ code }) }
    });
    pairing.openFromHost(verified.body.data);
    harness.runtime.pairingRequests.deny(pairing.requestId);
    const polled = await request(harness.baseUrl, "/v1/pair/status", {
      method: "POST",
      body: { requestId: pairing.requestId, data: pairing.sealToHost({}) }
    });
    assert.equal(polled.status, 200);
    const body = pairing.openFromHost(polled.body.data);
    assert.equal(body.state, "denied");
    assert.equal("token" in body, false);
    assert.equal(harness.runtime.devices.size, 0);
  });
});

test("pairing rejects a wrong code and locks after five failures", async () => {
  await withHarness(async (harness) => {
    const code = harness.runtime.pairing.snapshot().code;
    const wrongCode = code === "000000" ? "111111" : "000000";
    const pairing = await startPairing(harness);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const failure = await request(harness.baseUrl, "/v1/pair/verify", {
        method: "POST",
        body: { requestId: pairing.requestId, data: pairing.sealToHost({ code: wrongCode }) }
      });
      assert.equal(failure.status, 401);
      assert.equal(failure.body.error.code, "pairing-invalid");
    }
    const locked = await request(harness.baseUrl, "/v1/pair/verify", {
      method: "POST",
      body: { requestId: pairing.requestId, data: pairing.sealToHost({ code: wrongCode }) }
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error.code, "pairing-locked");
    assert.ok(Number(locked.headers.get("retry-after")) > 0);
    const correctWhileLocked = await request(harness.baseUrl, "/v1/pair/verify", {
      method: "POST",
      body: { requestId: pairing.requestId, data: pairing.sealToHost({ code }) }
    });
    assert.equal(correctWhileLocked.status, 429);
    assert.equal(correctWhileLocked.body.error.code, "pairing-locked");
  });
});

test("a successful pairing rotates the code", async () => {
  await withHarness(async (harness) => {
    const previousCode = harness.runtime.pairing.snapshot().code;
    await pairDevice(harness);
    const rotated = harness.runtime.pairing.snapshot().code;
    assert.notEqual(rotated, previousCode);
    const reused = await startPairing(harness, { code: previousCode });
    const retry = await request(harness.baseUrl, "/v1/pair/verify", {
      method: "POST",
      body: { requestId: reused.requestId, data: reused.sealToHost({ code: previousCode }) }
    });
    assert.equal(retry.status, 401);
    assert.equal(retry.body.error.code, "pairing-invalid");
  });
});

test("the legacy /v1/pair endpoint is closed", async () => {
  await withHarness(async (harness) => {
    const response = await request(harness.baseUrl, "/v1/pair", {
      method: "POST",
      body: { code: harness.runtime.pairing.snapshot().code, deviceName: "old app" }
    });
    assert.equal(response.status, 410);
    assert.equal(response.body.error.code, "upgrade-required");
  });
});

test("devices.json stores the digests, never the token", async () => {
  await withHarness(async (harness) => {
    const paired = await pairDevice(harness);
    const raw = await readFile(join(harness.dataDir, "devices.json"), "utf8");
    assert.equal(raw.includes(paired.token), false);
    assert.ok(raw.includes(hashToken(paired.token)));
    assert.ok(raw.includes(createHash("sha512").update(paired.token, "utf8").digest("hex")));
    assert.ok(raw.includes(paired.deviceId));
    const file = JSON.parse(raw);
    assert.equal(file.devices.length, 1);
    assert.equal(file.devices[0].name, "Pixel 9");
    assert.ok(raw.length > 0 && raw.endsWith("\n"));
  });
});

test("pairing writes pairing.json/txt/svg/png without a token and with the host key", async () => {
  await withHarness(async ({ dataDir, runtime }) => {
    const descriptor = JSON.parse(await readFile(join(dataDir, "pairing.json"), "utf8"));
    assert.equal(descriptor.hostId, runtime.hostState.hostId);
    assert.equal(descriptor.protocol, 1);
    assert.equal(descriptor.port, runtime.port);
    assert.match(descriptor.pairingCode, /^[0-9]{6}$/);
    assert.ok(descriptor.pairingExpiresAt > Date.now());
    assert.ok(Array.isArray(descriptor.addresses) && descriptor.addresses.length > 0);
    assert.equal("token" in descriptor, false);
    assert.equal("devices" in descriptor, false);
    const text = await readFile(join(dataDir, "pairing.txt"), "utf8");
    assert.ok(text.includes(descriptor.pairingCode));
    assert.ok(text.includes("dshremote://pair?"));
    assert.ok(text.includes("k=" + runtime.hostKey.publicKeyText));
    const png = await readFile(join(dataDir, "pairing.png"));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const svg = await readFile(join(dataDir, "pairing.svg"), "utf8");
    assert.ok(svg.includes("<svg"));
  });
});
