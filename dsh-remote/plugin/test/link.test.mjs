/**
 * GET /v1/link and the inspector behind it: did this phone arrive over the LAN,
 * a direct Tailscale path, or a DERP relay?
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyAddress,
  createLinkInspector,
  derpRegionName,
  normalizeAddress
} from "../src/net/link.mjs";
import { pairDevice, request, startHarness } from "./helpers/harness.mjs";

const PEER_DIRECT = {
  ID: "peer-1",
  HostName: "pixel-9",
  OS: "android",
  TailscaleIPs: ["100.64.0.10", "fd7a:115c:a1e0::1"],
  Online: true,
  CurAddr: "192.168.10.57:41641",
  Relay: "tok",
  LastSeen: "2026-11-28T00:10:00Z"
};

const PEER_RELAYED = { ...PEER_DIRECT, CurAddr: "", Relay: "tok" };

// Real `tailscale status --json` shape: `Self` and `Peer` are capitalised, and
// the peer map is keyed by node id.
const STATUS = JSON.stringify({
  Version: "1.78.1",
  Self: { ID: "self-1", HostName: "redmond", TailscaleIPs: ["100.100.163.121"], Online: true },
  Peer: { "node-1": PEER_DIRECT }
});

const STATUS_LOWERCASE = JSON.stringify({
  self: { ID: "self-1", HostName: "redmond", TailscaleIPs: ["100.100.163.121"], Online: true },
  peers: { "node-1": PEER_DIRECT }
});

/** An inspector whose CLI answer is fixed; records how often it ran. */
function inspectorFor(status, options = {}) {
  const calls = [];
  let clock = 1_000;
  const inspector = createLinkInspector({
    tailscalePath: "C:\\Program Files\\Tailscale\\tailscale.exe",
    now: () => clock,
    exists: () => true,
    run: async (exe) => {
      calls.push(exe);
      if (status instanceof Error) throw status;
      return typeof status === "string" ? status : JSON.stringify(status);
    },
    ...options
  });
  return { inspector, calls, tick: (ms) => { clock += ms; } };
}

test("addresses are normalised and classified", () => {
  assert.equal(normalizeAddress("::ffff:100.100.163.121"), "100.100.163.121");
  assert.equal(normalizeAddress("[fd7a::1]"), "fd7a::1");
  assert.equal(classifyAddress("::ffff:192.168.10.57"), "lan");
  assert.equal(classifyAddress("10.1.2.3"), "lan");
  assert.equal(classifyAddress("172.20.0.9"), "lan");
  assert.equal(classifyAddress("100.64.0.10"), "tailscale");
  assert.equal(classifyAddress("100.128.0.1"), "public", "outside CGNAT is not Tailscale");
  assert.equal(classifyAddress("127.0.0.1"), "loopback");
  assert.equal(classifyAddress("::1"), "loopback");
  assert.equal(classifyAddress(""), "public");
  assert.equal(derpRegionName("tok"), "东京");
  assert.equal(derpRegionName("nue"), "纽伦堡");
  assert.equal(derpRegionName("xyz"), "xyz", "unknown regions keep the code");
  assert.equal(derpRegionName(null), null);
});

test("a LAN request never launches the CLI", async () => {
  const { inspector, calls } = inspectorFor(STATUS);
  const link = await inspector.inspect("::ffff:192.168.10.57");
  assert.equal(link.via, "lan");
  assert.equal(link.direct, null);
  assert.equal(link.relay, null);
  assert.equal(link.tailscaleAvailable, true);
  assert.deepEqual(calls, [], "no process spawn for a LAN client");
  assert.equal(link.address, "192.168.10.57");
});

test("a direct Tailscale peer reports its endpoint and no relay", async () => {
  const { inspector } = inspectorFor(STATUS);
  const link = await inspector.inspect("::ffff:100.64.0.10");
  assert.equal(link.via, "tailscale");
  assert.equal(link.direct, true);
  assert.equal(link.endpoint, "192.168.10.57:41641");
  assert.equal(link.relay, "tok", "the last relay is still reported");
  assert.equal(link.relayName, "东京");
  assert.deepEqual(link.peer, { name: "pixel-9", os: "android", online: true, lastSeen: "2026-11-28T00:10:00Z" });
  assert.equal(link.tailscaleAvailable, true);
});

test("a relayed peer reports the DERP region and no endpoint", async () => {
  const { inspector } = inspectorFor({ self: {}, peers: { "peer-1": PEER_RELAYED } });
  const link = await inspector.inspect("100.64.0.10");
  assert.equal(link.direct, false);
  assert.equal(link.endpoint, null);
  assert.equal(link.relay, "tok");
  assert.equal(link.relayName, "东京");
  assert.equal(link.peer.online, true);
});

test("an unknown peer still answers with the address class", async () => {
  const { inspector } = inspectorFor(STATUS);
  const link = await inspector.inspect("100.90.90.90");
  assert.equal(link.via, "tailscale");
  assert.equal(link.direct, null);
  assert.equal(link.peer, null);
});

test("a lower-cased status shape parses as well", async () => {
  const { inspector } = inspectorFor(STATUS_LOWERCASE);
  const link = await inspector.inspect("100.64.0.10");
  assert.equal(link.direct, true);
  assert.equal(link.peer?.name, "pixel-9");
});

test("a missing CLI, a timeout and broken JSON degrade to an error code", async () => {
  const missing = createLinkInspector({
    tailscalePath: "D:\\nope\\tailscale.exe",
    exists: () => false,
    run: async () => {
      // execFile rejects with ENOENT when the binary is not there.
      throw Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
    }
  });
  const notInstalled = await missing.inspect("100.64.0.10");
  assert.equal(notInstalled.tailscaleAvailable, false);
  assert.equal(notInstalled.error, "not-installed");
  assert.equal(notInstalled.direct, null);

  const timedOut = inspectorFor(Object.assign(new Error("timeout"), { code: "timeout" }));
  const timeout = await timedOut.inspector.inspect("100.64.0.10");
  assert.equal(timeout.error, "timeout");
  assert.equal(timeout.tailscaleAvailable, false);

  const broken = inspectorFor("not json at all");
  const invalid = await broken.inspector.inspect("100.64.0.10");
  assert.equal(invalid.tailscaleAvailable, false);
  assert.equal(invalid.error, "exec-failed");
});

test("one CLI answer is reused inside the TTL and refreshed after it", async () => {
  const { inspector, calls, tick } = inspectorFor(STATUS, { ttlMs: 1000 });
  await inspector.inspect("100.64.0.10");
  await inspector.inspect("100.64.0.10");
  assert.equal(calls.length, 1, "the second call reuses the cached answer");
  tick(1500);
  await inspector.inspect("100.64.0.10");
  assert.equal(calls.length, 2);
  inspector.reset();
  await inspector.inspect("100.64.0.10");
  assert.equal(calls.length, 3);
});

test("a failing CLI is cached too, so a host without Tailscale does not re-spawn per request", async () => {
  const { inspector, calls, tick } = inspectorFor(Object.assign(new Error("boom"), { code: "exec-failed" }), { ttlMs: 1000 });
  await inspector.inspect("100.64.0.10");
  const afterFirst = calls.length;
  assert.equal(afterFirst, 1, "a non-ENOENT failure stops at the first candidate");
  await inspector.inspect("100.64.0.10");
  assert.equal(calls.length, afterFirst, "the cached failure costs no process launch");
  tick(1500);
  await inspector.inspect("100.64.0.10");
  assert.equal(calls.length, afterFirst + 1);
});

test("GET /v1/link answers with the inspector's verdict and needs a token", async () => {
  const harness = await startHarness({
    link: {
      inspect: async (address) => ({
        address,
        via: "tailscale",
        direct: true,
        endpoint: "192.168.10.57:41641",
        relay: null,
        relayName: null,
        peer: { name: "Pixel 9", os: "android", online: true, lastSeen: null },
        tailscaleAvailable: true,
        checkedAt: 1
      })
    }
  });
  try {
    const paired = await pairDevice(harness, { deviceName: "Pixel 9" });
    const denied = await request(harness.baseUrl, "/v1/link");
    assert.equal(denied.status, 401);

    const answer = await request(harness.baseUrl, "/v1/link", { token: paired.token });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.via, "tailscale");
    assert.equal(answer.body.direct, true);
    assert.equal(answer.body.endpoint, "192.168.10.57:41641");
    assert.equal(answer.body.peer.name, "Pixel 9");

    const host = await request(harness.baseUrl, "/v1/host", { token: paired.token });
    assert.equal(host.body.capabilities.link, true, "the app gates the card on this");
  } finally {
    await harness.close();
  }
});

test("a host without a working CLI still answers 200 with the address class", async () => {
  const harness = await startHarness({
    link: {
      inspect: async (address) => ({
        address, via: "tailscale", direct: null, endpoint: null, relay: null, relayName: null,
        peer: null, tailscaleAvailable: false, error: "not-installed", checkedAt: 1
      })
    }
  });
  try {
    const paired = await pairDevice(harness);
    const answer = await request(harness.baseUrl, "/v1/link", { token: paired.token });
    assert.equal(answer.status, 200, "an unknown answer is not an error");
    assert.equal(answer.body.tailscaleAvailable, false);
    assert.equal(answer.body.error, "not-installed");
  } finally {
    await harness.close();
  }
});
