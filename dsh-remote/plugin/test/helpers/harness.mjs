/**
 * Test harness: boots the real runtime (HTTP server, auth, SSE hub) against a
 * FakeBridge on an ephemeral port and offers small HTTP/SSE clients.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteRuntime } from "../../src/net/app.mjs";
import { FakeBridge, SILENT_LOGGER } from "./fake-bridge.mjs";
import { b64uDecode, b64uEncode, hkdf, newKeyPair, open, seal, sharedSecret, utf8 } from "../../src/crypto/box.mjs";

/** @param {number} ms */
export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Remove a temp directory, retrying while Windows reports ENOTEMPTY because a
 * just-finished atomic write is still settling. Test-only helper.
 * @param {string} dir
 * @param {number} [attempts]
 */
export async function removeDir(dir, attempts = 8) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === attempts - 1) throw error;
      await delay(30);
    }
  }
}

/**
 * Boot a runtime with a FakeBridge.
 * @param {{fake?: FakeBridge, config?: object, now?: () => number,
 *   interfaces?: object, logger?: object}} [options]
 */
export async function startHarness(options) {
  const settings = options ?? {};
  const dataDir = await mkdtemp(join(tmpdir(), "dsh-remote-test-"));
  const runtime = await createRemoteRuntime({
    rawConfig: { port: 0, dataDir, logLevel: "silent", ...(settings.config ?? {}) },
    now: settings.now,
    interfaces: settings.interfaces ?? {},
    logger: settings.logger ?? SILENT_LOGGER,
    rateLimit: settings.rateLimit,
    pairRateLimit: settings.pairRateLimit,
    pingIntervalMs: settings.pingIntervalMs,
    link: settings.link,
    account: settings.account,
    // Never the real restart controller here: its helper would stop the test
    // runner. Tests that exercise the route inject their own stub.
    restart: settings.restart ?? {
      available: () => false,
      request: () => ({ ok: false, error: "restart is disabled in tests" })
    },
    shutdown: settings.shutdown ?? {
      available: () => false,
      request: () => ({ ok: false, error: "shutdown is disabled in tests" })
    },
    reboot: settings.reboot ?? {
      available: () => false,
      request: () => ({ ok: false, error: "reboot is disabled in tests" })
    },
    ...(settings.attachmentsRoot === undefined ? {} : { attachmentsRoot: settings.attachmentsRoot })
  });
  const bridge = settings.fake ?? new FakeBridge({ handlers: runtime.bridgeHandlers() });
  if (bridge.handlers === undefined || Object.keys(bridge.handlers).length === 0) {
    bridge.handlers = runtime.bridgeHandlers();
  }
  runtime.attachBridge(bridge);
  await runtime.start();
  const baseUrl = "http://127.0.0.1:" + runtime.port;
  return {
    runtime,
    bridge,
    dataDir,
    port: runtime.port,
    baseUrl,
    async close() {
      await runtime.stop();
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          await rm(dataDir, { recursive: true, force: true });
          return;
        } catch (error) {
          if (attempt === 5) throw error;
          await delay(20);
        }
      }
    }
  };
}

/**
 * JSON request helper.
 * @param {string} baseUrl
 * @param {string} path
 * @param {{method?: string, token?: string, body?: unknown, rawBody?: string,
 *   headers?: Record<string,string>}} [options]
 */
export async function request(baseUrl, path, options) {
  const settings = options ?? {};
  const headers = { ...(settings.headers ?? {}) };
  if (settings.token !== undefined) headers.authorization = "Bearer " + settings.token;
  let body;
  if (settings.rawBody !== undefined) {
    body = settings.rawBody;
    headers["content-type"] = headers["content-type"] ?? "application/json";
  } else if (settings.body !== undefined) {
    body = JSON.stringify(settings.body);
    headers["content-type"] = "application/json";
  }
  const response = await fetch(baseUrl + path, { method: settings.method ?? "GET", headers, body });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, body: json };
}

/**
 * Open an SSE connection and expose parsed events.
 * @param {string} baseUrl
 * @param {string} token
 */
export async function openSse(baseUrl, token) {
  const controller = new AbortController();
  const response = await fetch(baseUrl + "/v1/events?token=" + encodeURIComponent(token), {
    headers: { accept: "text/event-stream" },
    signal: controller.signal
  });
  const events = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  const pump = () => {
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const event = parseFrame(raw);
      if (event !== null) events.push(event);
      boundary = buffer.indexOf("\n\n");
    }
  };
  const readLoop = (async () => {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        pump();
      }
    } catch {
      // aborted by close()
    } finally {
      finished = true;
    }
  })();
  return {
    events,
    status: response.status,
    headers: response.headers,
    get finished() {
      return finished;
    },
    async waitFor(name, timeoutMs) {
      const deadline = Date.now() + (timeoutMs ?? 5000);
      while (Date.now() < deadline) {
        const index = events.findIndex((event) => event.event === name);
        if (index !== -1) return events.splice(index, 1)[0];
        await delay(5);
      }
      throw new Error("timed out waiting for SSE event " + name + "; seen: " + events.map((event) => event.event).join(","));
    },
    async waitForMatching(name, predicate, timeoutMs) {
      const deadline = Date.now() + (timeoutMs ?? 5000);
      while (Date.now() < deadline) {
        const index = events.findIndex((event) => event.event === name && predicate(event));
        if (index !== -1) return events.splice(index, 1)[0];
        await delay(5);
      }
      throw new Error("timed out waiting for matching SSE event " + name);
    },
    close() {
      controller.abort();
      return readLoop;
    }
  };
}

/**
 * Parse one SSE frame block.
 * @param {string} raw
 */
export function parseFrame(raw) {
  const event = { id: null, event: "message", data: null };
  for (const line of raw.split("\n")) {
    if (line.startsWith("id:")) event.id = Number(line.slice(3).trim());
    else if (line.startsWith("event:")) event.event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      try {
        event.data = JSON.parse(payload);
      } catch {
        event.data = payload;
      }
    }
  }
  if (event.data === null && event.event === "message" && event.id === null) return null;
  return event;
}

/**
 * Pair a fresh device through the public endpoint.
 * @param {Awaited<ReturnType<typeof startHarness>>} harness
 * @param {{code?: string, deviceName?: string, platform?: string, deviceId?: string}} [options]
 */
export async function startPairing(harness, options) {
  const ephemeral = newKeyPair();
  const started = await request(harness.baseUrl, "/v1/pair/start", {
    method: "POST",
    body: {
      pubKey: b64uEncode(ephemeral.publicKey),
      deviceName: options?.deviceName ?? "Pixel 9",
      platform: options?.platform ?? "android",
      appVersion: "0.1.0",
      ...(options?.deviceId === undefined ? {} : { deviceId: options.deviceId })
    }
  });
  if (started.status !== 200) throw new Error("pair start failed: " + started.status + " " + started.text);
  const hostPublicKey = b64uDecode(started.body.hostKey);
  if (hostPublicKey === null || hostPublicKey.length !== 32) throw new Error("pair start returned no host key");
  const pairingKey = hkdf(
    sharedSecret(hostPublicKey, ephemeral.secretKey),
    utf8("dshremote-pair-v1"),
    "pair|" + started.body.requestId,
    32
  );
  let phoneSeq = 0;
  let hostSeq = 0;
  const sealToHost = (payload) => {
    phoneSeq += 1;
    return b64uEncode(seal(pairingKey, 0, phoneSeq, utf8(JSON.stringify(payload))));
  };
  const openFromHost = (data) => {
    hostSeq += 1;
    const opened = open(pairingKey, 1, hostSeq, b64uDecode(data));
    if (opened === null) throw new Error("could not decrypt the pairing reply");
    return JSON.parse(Buffer.from(opened).toString("utf8"));
  };
  return { requestId: started.body.requestId, pairingKey, sealToHost, openFromHost, ephemeral, hostPublicKey };
}

export async function pairDevice(harness, options) {
  const code = options?.code ?? harness.runtime.pairing.snapshot().code;
  const pairing = await startPairing(harness, options);
  const { requestId, sealToHost, openFromHost } = pairing;
  const verified = await request(harness.baseUrl, "/v1/pair/verify", {
    method: "POST",
    body: { requestId, data: sealToHost({ code }) }
  });
  if (verified.status !== 200) throw new Error("pair verify failed: " + verified.status + " " + verified.text);
  openFromHost(verified.body.data);
  let status = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const polled = await request(harness.baseUrl, "/v1/pair/status", {
      method: "POST",
      body: { requestId, data: sealToHost({}) }
    });
    if (polled.status !== 200) throw new Error("pair status failed: " + polled.status + " " + polled.text);
    status = openFromHost(polled.body.data);
    if (status.state === "approved") break;
    if (status.state === "denied") throw new Error("pairing denied");
    if (options?.autoApprove !== false) {
      await harness.runtime.pairingRequests.approve(requestId, harness.runtime.devices);
    }
    await delay(5);
  }
  if (status === null || status.state !== "approved") throw new Error("pairing was not approved in time");
  return { token: status.token, deviceId: status.deviceId, host: harness.runtime.service.pairingHostPayload() };
}
