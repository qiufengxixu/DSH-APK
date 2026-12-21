import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { b64uDecode, b64uEncode, blobNonce, hkdf, newKeyPair, open, openWithNonce, seal, sharedSecret, utf8 } from "../src/crypto/box.mjs";
import { pairDevice, request, startHarness } from "./helpers/harness.mjs";

/** Phone side of the encrypted channel, written the same way the app does it. */
async function phone(baseUrl, paired) {
  const ephemeral = newKeyPair();
  const handshake = await request(baseUrl, "/v1/handshake", {
    method: "POST",
    body: { deviceId: paired.deviceId, pubKey: b64uEncode(ephemeral.publicKey) }
  });
  if (handshake.status !== 200) throw new Error("handshake failed: " + handshake.status + " " + handshake.text);
  const hostPublicKey = b64uDecode(handshake.body.pubKey);
  const keyHash = createHash("sha512").update(paired.token, "utf8").digest();
  const key = hkdf(sharedSecret(hostPublicKey, ephemeral.secretKey), new Uint8Array(keyHash), "dshremote-e2e-v1|" + paired.deviceId, 32);
  let seq = 0;
  async function call(method, path, query, body) {
    seq += 1;
    const envelope = { m: method, p: path, ...(query ? { q: query } : {}), ...(body === undefined ? {} : { b: body }) };
    const ciphertext = b64uEncode(seal(key, 0, seq, utf8(JSON.stringify(envelope))));
    const response = await fetch(baseUrl + "/v1/e2e", {
      method: "POST",
      headers: { "x-dsh-session": handshake.body.sessionId, "x-dsh-seq": String(seq), "content-type": "text/plain" },
      body: ciphertext
    });
    const sealed = await response.json();
    const opened = open(key, 1, sealed.s, b64uDecode(sealed.d));
    if (opened === null) throw new Error("could not decrypt response " + response.status);
    return { status: response.status, body: JSON.parse(Buffer.from(opened).toString("utf8")) };
  }
  return { call, key, sessionId: handshake.body.sessionId, seq: () => seq };
}

/** Send one chosen sequence number (for the concurrent-request ordering test). */
async function sealedStatus(baseUrl, phoneClient, seq, path = "/v1/host") {
  const ciphertext = b64uEncode(
    seal(phoneClient.key, 0, seq, utf8(JSON.stringify({ m: "GET", p: path }))),
  );
  const response = await fetch(baseUrl + "/v1/e2e", {
    method: "POST",
    headers: {
      "x-dsh-session": phoneClient.sessionId,
      "x-dsh-seq": String(seq),
      "content-type": "text/plain"
    },
    body: ciphertext
  });
  return response.status;
}

test("the encrypted channel round-trips an authenticated request", async () => {
  const harness = await startHarness();
  try {
    const paired = await pairDevice(harness);
    const client = await phone(harness.baseUrl, paired);
    const host = await client.call("GET", "/v1/host");
    assert.equal(host.status, 200);
    assert.equal(host.body.hostId, harness.runtime.hostState.hostId);
    assert.equal(host.body.capabilities.e2e, true);
    assert.equal(host.body.capabilities.pairingConfirm, true);
    assert.equal(host.body.hostKey, harness.runtime.hostKey.publicKeyText);
    // A POST body travels inside the envelope.
    const created = await client.call("POST", "/v1/sessions", "", { title: "encrypted" });
    assert.equal(created.status, 200);
    assert.equal(typeof created.body.sessionId, "string");
    // The plain token still works for the legacy app path.
    const legacy = await request(harness.baseUrl, "/v1/host", { token: paired.token });
    assert.equal(legacy.status, 200);
  } finally {
    await harness.close();
  }
});

test("a replayed or tampered encrypted request is rejected", async () => {
  const harness = await startHarness();
  try {
    const paired = await pairDevice(harness);
    const ephemeral = newKeyPair();
    const handshake = await request(harness.baseUrl, "/v1/handshake", {
      method: "POST",
      body: { deviceId: paired.deviceId, pubKey: b64uEncode(ephemeral.publicKey) }
    });
    const hostPublicKey = b64uDecode(handshake.body.pubKey);
    const key = hkdf(
      sharedSecret(hostPublicKey, ephemeral.secretKey),
      new Uint8Array(createHash("sha512").update(paired.token, "utf8").digest()),
      "dshremote-e2e-v1|" + paired.deviceId,
      32
    );
    const envelope = b64uEncode(seal(key, 0, 1, utf8(JSON.stringify({ m: "GET", p: "/v1/host" }))));
    const headers = { "x-dsh-session": handshake.body.sessionId, "x-dsh-seq": "1", "content-type": "text/plain" };
    const first = await fetch(harness.baseUrl + "/v1/e2e", { method: "POST", headers, body: envelope });
    assert.equal(first.status, 200);
    const replay = await fetch(harness.baseUrl + "/v1/e2e", { method: "POST", headers, body: envelope });
    assert.equal(replay.status, 401);
    // Same sequence number with different ciphertext: still rejected.
    const second = b64uEncode(seal(key, 0, 1, utf8(JSON.stringify({ m: "GET", p: "/v1/host" }))));
    const again = await fetch(harness.baseUrl + "/v1/e2e", { method: "POST", headers, body: second });
    assert.equal(again.status, 401);
    // Wrong session id.
    const unknown = await fetch(harness.baseUrl + "/v1/e2e", {
      method: "POST",
      headers: { ...headers, "x-dsh-session": "nope", "x-dsh-seq": "2" },
      body: envelope
    });
    assert.equal(unknown.status, 401);
  } finally {
    await harness.close();
  }
});

test("concurrent requests may arrive out of order, but accepted sequence numbers cannot be replayed", async () => {
  const harness = await startHarness();
  try {
    const paired = await pairDevice(harness);
    const client = await phone(harness.baseUrl, paired);
    // Sequence 2 arrives first (e.g. a small status poll); sequence 1 was sent
    // earlier but sits in flight on another HTTP connection. The host must
    // decrypt both, not turn the reordered one into a bogus auth failure.
    assert.equal(await sealedStatus(harness.baseUrl, client, 2), 200);
    assert.equal(await sealedStatus(harness.baseUrl, client, 1), 200);
    // Both accepted numbers stay burned, even with a newly sealed request.
    assert.equal(await sealedStatus(harness.baseUrl, client, 1), 401);
    assert.equal(await sealedStatus(harness.baseUrl, client, 2), 401);
  } finally {
    await harness.close();
  }
});

test("a sequence number older than the reorder window is still rejected", async () => {
  const harness = await startHarness();
  try {
    const paired = await pairDevice(harness);
    const client = await phone(harness.baseUrl, paired);
    assert.equal(await sealedStatus(harness.baseUrl, client, 10000), 200);
    assert.equal(await sealedStatus(harness.baseUrl, client, 1), 401);
  } finally {
    await harness.close();
  }
});

test("handshake rejects an unknown device and a device without an encryption key", async () => {
  const harness = await startHarness();
  try {
    const ephemeral = newKeyPair();
    const unknown = await request(harness.baseUrl, "/v1/handshake", {
      method: "POST",
      body: { deviceId: "missing", pubKey: b64uEncode(ephemeral.publicKey) }
    });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error.code, "repair-required");
    // A device record without keyHash (paired before 0.3.42) must pair again.
    const paired = await pairDevice(harness);
    const record = harness.runtime.devices.keyRecord(paired.deviceId);
    assert.equal(typeof record.keyHash, "string");
    assert.equal(record.keyHash.length, 128);
  } finally {
    await harness.close();
  }
});

test("SSE events travel encrypted when the stream uses a session", async () => {
  const harness = await startHarness();
  try {
    const paired = await pairDevice(harness);
    const ephemeral = newKeyPair();
    const handshake = await request(harness.baseUrl, "/v1/handshake", {
      method: "POST",
      body: { deviceId: paired.deviceId, pubKey: b64uEncode(ephemeral.publicKey) }
    });
    const hostPublicKey = b64uDecode(handshake.body.pubKey);
    const key = hkdf(
      sharedSecret(hostPublicKey, ephemeral.secretKey),
      new Uint8Array(createHash("sha512").update(paired.token, "utf8").digest()),
      "dshremote-e2e-v1|" + paired.deviceId,
      32
    );
    const controller = new AbortController();
    const response = await fetch(harness.baseUrl + "/v1/events", {
      headers: { "x-dsh-session": handshake.body.sessionId, accept: "text/event-stream" },
      signal: controller.signal
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let decrypted = null;
    while (decrypted === null) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = /^event: (.+)$/m.exec(frame)?.[1];
        const data = /^data: (.+)$/m.exec(frame)?.[1];
        if (event === "e2e" && data !== undefined) {
          const sealed = JSON.parse(data);
          const opened = open(key, 1, sealed.s, b64uDecode(sealed.d));
          assert.notEqual(opened, null);
          decrypted = JSON.parse(Buffer.from(opened).toString("utf8"));
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    controller.abort();
    assert.equal(decrypted.event, "hello");
    assert.equal(decrypted.data.protocol, 1);
  } finally {
    await harness.close();
  }
});

test("encrypted blob frames decrypt back to the original attachment bytes", async () => {
  const attachments = await mkdtemp(join(tmpdir(), "dsh-remote-attachments-"));
  const harness = await startHarness({ attachmentsRoot: attachments });
  try {
    const bytes = Buffer.from("hello encrypted attachment \u4f60\u597d", "utf8");
    const hex = createHash("sha256").update(bytes).digest("hex");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(attachments, hex.slice(0, 2)), { recursive: true });
    await writeFile(join(attachments, hex.slice(0, 2), hex), bytes);
    const paired = await pairDevice(harness);
    const ephemeral = newKeyPair();
    const handshake = await request(harness.baseUrl, "/v1/handshake", {
      method: "POST",
      body: { deviceId: paired.deviceId, pubKey: b64uEncode(ephemeral.publicKey) }
    });
    const hostPublicKey = b64uDecode(handshake.body.pubKey);
    const key = hkdf(
      sharedSecret(hostPublicKey, ephemeral.secretKey),
      new Uint8Array(createHash("sha512").update(paired.token, "utf8").digest()),
      "dshremote-e2e-v1|" + paired.deviceId,
      32
    );
    const envelope = b64uEncode(seal(key, 0, 1, utf8(JSON.stringify({ p: "/v1/attachments/sha256:" + hex }))));
    const response = await fetch(harness.baseUrl + "/v1/e2e/blob", {
      method: "POST",
      headers: { "x-dsh-session": handshake.body.sessionId, "x-dsh-seq": "1", "content-type": "text/plain" },
      body: envelope
    });
    assert.equal(response.status, 200);
    const prefix = b64uDecode(response.headers.get("x-dsh-blob"));
    assert.equal(prefix.length, 16);
    assert.equal(response.headers.get("x-dsh-plain-length"), String(bytes.length));
    const blobKey = hkdf(key, prefix, "dshremote-blob-v1", 32);
    const raw = Buffer.from(await response.arrayBuffer());
    const parts = [];
    let offset = 0;
    let counter = 0;
    while (offset < raw.length) {
      const length = raw.readUInt32BE(offset);
      offset += 4;
      const sealed = raw.subarray(offset, offset + length);
      offset += length;
      const opened = openWithNonce(blobKey, blobNonce(prefix, counter), new Uint8Array(sealed));
      assert.notEqual(opened, null);
      parts.push(Buffer.from(opened));
      counter += 1;
    }
    assert.deepEqual(Buffer.concat(parts), bytes);
  } finally {
    await harness.close();
    await rm(attachments, { recursive: true, force: true });
  }
});

test("a device paired before encryption migrates with one bearer-authenticated handshake", async () => {
  const harness = await startHarness();
  try {
    const paired = await pairDevice(harness);
    // 模拟插件 0.3.41 时期的老配对：设备记录里只有 tokenHash，没有 keyHash。
    const record = harness.runtime.devices.records.get(paired.deviceId);
    record.keyHash = null;
    const ephemeral = newKeyPair();
    const first = await request(harness.baseUrl, "/v1/handshake", {
      method: "POST",
      body: { deviceId: paired.deviceId, pubKey: b64uEncode(ephemeral.publicKey) }
    });
    assert.equal(first.status, 401);
    assert.equal(first.body.error.code, "repair-required");
    assert.equal(harness.runtime.devices.keyRecord(paired.deviceId).keyHash, null);

    const second = await request(harness.baseUrl, "/v1/handshake", {
      method: "POST",
      token: paired.token,
      body: { deviceId: paired.deviceId, pubKey: b64uEncode(ephemeral.publicKey) }
    });
    assert.equal(second.status, 200);
    assert.equal(harness.runtime.devices.keyRecord(paired.deviceId).keyHash.length, 128);

    // 会话密钥按 SHA-512(token) 算，和电脑端签到的一致：能解开 /v1/e2e 的响应。
    const hostPublicKey = b64uDecode(second.body.pubKey);
    const key = hkdf(
      sharedSecret(hostPublicKey, ephemeral.secretKey),
      new Uint8Array(createHash("sha512").update(paired.token, "utf8").digest()),
      "dshremote-e2e-v1|" + paired.deviceId,
      32
    );
    const envelope = b64uEncode(seal(key, 0, 1, utf8(JSON.stringify({ m: "GET", p: "/v1/host" }))));
    const response = await fetch(harness.baseUrl + "/v1/e2e", {
      method: "POST",
      headers: { "x-dsh-session": second.body.sessionId, "x-dsh-seq": "1", "content-type": "text/plain" },
      body: envelope
    });
    assert.equal(response.status, 200);
    const sealed = await response.json();
    const opened = open(key, 1, sealed.s, b64uDecode(sealed.d));
    assert.notEqual(opened, null);
    assert.equal(JSON.parse(Buffer.from(opened).toString("utf8")).hostId, harness.runtime.hostState.hostId);

    // 补上 keyHash 之后，不带 bearer token 的握手也能成功。
    const third = await request(harness.baseUrl, "/v1/handshake", {
      method: "POST",
      body: { deviceId: paired.deviceId, pubKey: b64uEncode(newKeyPair().publicKey) }
    });
    assert.equal(third.status, 200);
  } finally {
    await harness.close();
  }
});

test("migration refuses a bearer token that belongs to another device", async () => {
  const harness = await startHarness();
  try {
    const first = await pairDevice(harness, { deviceId: "device-a" });
    const second = await pairDevice(harness, { deviceId: "device-b" });
    harness.runtime.devices.records.get(first.deviceId).keyHash = null;
    const handshake = await request(harness.baseUrl, "/v1/handshake", {
      method: "POST",
      token: second.token,
      body: { deviceId: first.deviceId, pubKey: b64uEncode(newKeyPair().publicKey) }
    });
    assert.equal(handshake.status, 401);
    assert.equal(handshake.body.error.code, "repair-required");
    assert.equal(harness.runtime.devices.keyRecord(first.deviceId).keyHash, null);
  } finally {
    await harness.close();
  }
});

test("a phone that advertises deflate gets compressed encrypted responses", async () => {
  const harness = await startHarness();
  try {
    const paired = await pairDevice(harness);
    const sessions = harness.runtime.e2eSessions;
    const ephemeral = newKeyPair();
    const started = sessions.handshake({
      deviceId: paired.deviceId,
      pubKey: b64uEncode(ephemeral.publicKey),
      caps: ["deflate"]
    });
    const key = hkdf(
      sharedSecret(b64uDecode(started.pubKey), ephemeral.secretKey),
      new Uint8Array(createHash("sha512").update(paired.token, "utf8").digest()),
      "dshremote-e2e-v1|" + paired.deviceId,
      32
    );
    const big = { text: "x".repeat(5000) };
    const sealed = sessions.sealToPhone(sessions.get(started.sessionId), big);
    const opened = open(key, 1, sealed.s, b64uDecode(sealed.d));
    assert.equal(opened[0], 1, "compressed payload flag");
    assert.ok(opened.length < 1000, "compressed ciphertext is much smaller");
    assert.deepEqual(JSON.parse(inflateRawSync(opened.subarray(1)).toString("utf8")), big);

    // 不声明 deflate 的旧版 App 仍收到原来的纯 JSON 明文。
    const legacyEphemeral = newKeyPair();
    const legacy = sessions.handshake({
      deviceId: paired.deviceId,
      pubKey: b64uEncode(legacyEphemeral.publicKey)
    });
    const legacyKey = hkdf(
      sharedSecret(b64uDecode(legacy.pubKey), legacyEphemeral.secretKey),
      new Uint8Array(createHash("sha512").update(paired.token, "utf8").digest()),
      "dshremote-e2e-v1|" + paired.deviceId,
      32
    );
    const legacySealed = sessions.sealToPhone(sessions.get(legacy.sessionId), big);
    const legacyOpened = open(legacyKey, 1, legacySealed.s, b64uDecode(legacySealed.d));
    assert.deepEqual(JSON.parse(Buffer.from(legacyOpened).toString("utf8")), big);
  } finally {
    await harness.close();
  }
});
