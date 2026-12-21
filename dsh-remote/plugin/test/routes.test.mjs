import test from "node:test";
import assert from "node:assert/strict";
import { FakeBridge, makeSessionRow } from "./helpers/fake-bridge.mjs";
import { pairDevice, request, startHarness } from "./helpers/harness.mjs";
import { PLUGIN_VERSION } from "./helpers/plugin-version.mjs";
import { fitNewestRecords } from "../src/net/service.mjs";

/** Boot a harness, run a body, always close both the listener and the temp home. */
async function withHarness(options, body) {
  const harness = await startHarness(options);
  try {
    return await body(harness);
  } finally {
    await harness.close();
  }
}

test("GET /v1/health is public and reports host identity", async () => {
  await withHarness({}, async ({ baseUrl, runtime }) => {
    const response = await request(baseUrl, "/v1/health");
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.name, "dsh-remote");
    assert.equal(response.body.protocol, 1);
    assert.equal(response.body.hostId, runtime.hostState.hostId);
    assert.equal(response.body.pairingRequired, true);
    assert.equal(typeof response.body.time, "number");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-type"), /application\/json; charset=utf-8/);
  });
});

test("protected routes require a bearer token", async () => {
  await withHarness({}, async ({ baseUrl }) => {
    for (const path of ["/v1/host", "/v1/sessions", "/v1/devices", "/v1/approvals", "/v1/models"]) {
      const anonymous = await request(baseUrl, path);
      assert.equal(anonymous.status, 401, path);
      assert.equal(anonymous.body.error.code, "unauthorized", path);
      const bogus = await request(baseUrl, path, { token: "f".repeat(64) });
      assert.equal(bogus.status, 401, path);
    }
  });
});

test("query-string tokens are only accepted on the SSE endpoint", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const response = await request(harness.baseUrl, "/v1/host?token=" + paired.token);
    assert.equal(response.status, 401);
    assert.equal(response.body.error.code, "unauthorized");
    // The same token works in the query for EventSource, which cannot set headers.
    const sseResponse = await fetch(harness.baseUrl + "/v1/events?token=" + paired.token);
    assert.equal(sseResponse.status, 200);
    assert.match(sseResponse.headers.get("content-type"), /text\/event-stream/);
    await sseResponse.body.cancel();
  });
});

test("GET /v1/host exposes capabilities and the current device flag", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const response = await request(harness.baseUrl, "/v1/host", { token: paired.token });
    assert.equal(response.status, 200);
    assert.equal(response.body.hostId, harness.runtime.hostState.hostId);
    assert.equal(response.body.protocol, 1);
    assert.equal(response.body.pluginVersion, PLUGIN_VERSION);
    assert.equal(response.body.capabilities.assistantStream, true);
    assert.equal(response.body.capabilities.approvals, true);
    assert.equal(response.body.capabilities.images, true);
    assert.equal(response.body.defaultCwd, "D:\\Code\\demo");
    assert.equal(response.body.devices.length, 1);
    assert.equal(response.body.devices[0].current, true);
    assert.equal(response.body.devices[0].name, "Pixel 9");
    // The LAN URLs are read from the host's interfaces at request time, so the
    // shape is asserted here; the values belong to whichever machine runs it.
    assert.ok(Array.isArray(response.body.lanUrls), "lanUrls must be an array");
    for (const url of response.body.lanUrls) {
      assert.match(url, /^http:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/);
    }
  });
});

test("health and host expose the DSH compatibility report", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const report = {
      ok: false,
      dshVersion: "0.4.0-test",
      modelCatalog: null,
      issues: [{ id: "models.catalog", severity: "error", message: "DSH 模型目录接口不存在" }]
    };
    harness.bridge.host.compatibility = report;
    const health = await request(harness.baseUrl, "/v1/health");
    assert.deepEqual(health.body.compatibility, report);
    const host = await request(harness.baseUrl, "/v1/host", { token: paired.token });
    assert.deepEqual(host.body.compatibility, report);
  });
});

test("a missing DSH method becomes an actionable feature-unavailable error", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    harness.bridge.compatibilityInfo = () => ({
      ok: false,
      dshVersion: "0.4.0-test",
      issues: [{
        id: "sessionController.list",
        severity: "error",
        message: "DSH sessionController.list() 不存在或被改名"
      }]
    });
    harness.bridge.listSessions = async () => {
      throw new TypeError("this.controller.list is not a function");
    };
    const response = await request(harness.baseUrl, "/v1/sessions", { token: paired.token });
    assert.equal(response.status, 503);
    assert.equal(response.body.error.code, "feature-unavailable");
    assert.match(response.body.error.message, /sessionController\.list/);
    assert.match(response.body.error.message, /DSH 接口不兼容/);
  });
});

test("GET /v1/sessions forwards limit and returns rows", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const response = await request(harness.baseUrl, "/v1/sessions?limit=5", { token: paired.token });
    assert.equal(response.status, 200);
    assert.equal(response.body.items.length, 1);
    assert.equal(response.body.nextCursor, null);
    assert.deepEqual(harness.bridge.listRequests.at(-1), { limit: 5, cursor: null });
    assert.equal(response.body.items[0].sessionId, "session-1");
    assert.equal(response.body.items[0].agentPreset, "standard");
  });
});

test("GET /v1/sessions preserves all projects independently of conversation pagination", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const workspaces = Array.from({ length: 17 }, (_, i) => ({ id: 'w' + i, title: '项目 ' + i, path: 'D:/project-' + i }));
    harness.bridge.listSessions = async () => ({ items: [], nextCursor: null, workspaces });
    const response = await request(harness.baseUrl, "/v1/sessions?limit=1", { token: paired.token });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.items, []);
    assert.deepEqual(response.body.workspaces, workspaces);
    harness.bridge.listSessions = async () => ({ items: [], workspaces: [] });
    assert.deepEqual((await request(harness.baseUrl, "/v1/sessions", { token: paired.token })).body.workspaces, []);
  });
});

test("GET /v1/sessions/:id returns the snapshot and maps bridge errors", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const found = await request(harness.baseUrl, "/v1/sessions/session-1", { token: paired.token });
    assert.equal(found.status, 200);
    assert.equal(found.body.sessionId, "session-1");
    assert.equal(found.body.header.id, "session-1");
    const missing = await request(harness.baseUrl, "/v1/sessions/session-nope", { token: paired.token });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "session-not-found");
  });
});

test("POST /v1/sessions creates a session and validates cwd", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const created = await request(harness.baseUrl, "/v1/sessions", {
      method: "POST",
      token: paired.token,
      body: { cwd: "D:\\Code\\demo", agentPreset: "standard" }
    });
    assert.equal(created.status, 200);
    assert.match(created.body.sessionId, /^session-/);
    assert.equal(created.body.agentPreset, "standard");
    assert.deepEqual(harness.bridge.createCalls.at(-1), { cwd: "D:\\Code\\demo", agentPreset: "standard" });
    const invalid = await request(harness.baseUrl, "/v1/sessions", { method: "POST", token: paired.token, body: { cwd: 42 } });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error.code, "invalid-argument");
  });
});

test("history is sorted by seq and forwards paging options", async () => {
  const records = [
    { type: "event", event: { type: "user/message", seq: 5 } },
    { type: "event", event: { type: "assistant/message", seq: 2 } }
  ];
  const fake = new FakeBridge({ historyRecords: { "session-1": records } });
  await withHarness({ fake }, async (harness) => {
    const paired = await pairDevice(harness);
    const response = await request(harness.baseUrl, "/v1/sessions/session-1/history?beforeSeq=9&maxMessages=10", { token: paired.token });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.records.map((record) => record.event.seq), [2, 5]);
    assert.equal(response.body.cursor, 2);
    assert.equal(response.body.hasMore, false);
    assert.deepEqual(harness.bridge.historyRequests.at(-1), { sessionId: "session-1", options: { maxMessages: 10, beforeSeq: 9 } });
  });
});

test("history responses keep the newest records inside the payload budget", async () => {
  const records = Array.from({ length: 20 }, (_, index) => ({
    type: "event",
    event: {
      type: "assistant/message",
      seq: index + 1,
      time: index + 1,
      data: { message: { role: "assistant", content: [{ type: "text", text: "x".repeat(40_000) }] } }
    }
  }));
  const fake = new FakeBridge({ historyRecords: { "session-1": records } });
  await withHarness({ fake }, async (harness) => {
    const paired = await pairDevice(harness);
    const response = await request(harness.baseUrl, "/v1/sessions/session-1/history?maxMessages=20", { token: paired.token });
    assert.equal(response.status, 200);
    assert.ok(response.body.records.length > 0);
    assert.ok(response.body.records.length < records.length);
    // Newest records survive, and paging can continue from the oldest one kept.
    assert.equal(response.body.records.at(-1).event.seq, 20);
    assert.equal(response.body.cursor, response.body.records[0].event.seq);
    assert.equal(response.body.hasMore, true);
    const bytes = Buffer.byteLength(JSON.stringify(response.body.records), "utf8");
    // 256 KB budget plus the unavoidable overhead of a single large record envelope.
    assert.ok(bytes <= 256 * 1024 + 1024, String(bytes));
  });
});

test("fitNewestRecords keeps at least one record even if it alone is too large", () => {
  const huge = { type: "event", event: { seq: 9, data: { text: "x".repeat(400_000) } } };
  const fitted = fitNewestRecords([{ type: "event", event: { seq: 8 } }, huge], 1000);
  assert.equal(fitted.trimmed, true);
  assert.deepEqual(fitted.records, [huge]);
  assert.deepEqual(fitNewestRecords([], 1000), { records: [], trimmed: false });
});

test('POST /v1/sessions forwards Workspace identity and rejects ambiguous or invalid locations', async () => {
  await withHarness({}, async (harness) => {
    const { token } = await pairDevice(harness);
    const result = await request(harness.baseUrl, '/v1/sessions', { method: 'POST', token, body: { workspaceId: 'workspace-demo' } });
    assert.equal(result.status, 200);
    assert.deepEqual(harness.bridge.createCalls.at(-1), { workspaceId: 'workspace-demo' });
    const count = harness.bridge.createCalls.length;
    for (const body of [{ workspaceId: 42 }, { workspaceId: '' }, { workspaceId: 'w', cwd: 'D:/demo' }]) {
      const invalid = await request(harness.baseUrl, '/v1/sessions', { method: 'POST', token, body });
      assert.equal(invalid.status, 400);
    }
    assert.equal(harness.bridge.createCalls.length, count);
  });
});

test("archiving hides one conversation and reports the resulting archive set", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const archived = await request(harness.baseUrl, "/v1/sessions/session-1/archive", { method: "POST", token: paired.token });
    assert.equal(archived.status, 200);
    assert.deepEqual(archived.body, { archived: true, archivedSessionIds: ["session-1"] });
    assert.deepEqual(harness.bridge.archiveCalls, ["session-1"]);

    const missing = await request(harness.baseUrl, "/v1/sessions/session-gone/archive", { method: "POST", token: paired.token });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "session-not-found");
  });
});

test("cancel, rename, and model selection forward validated payloads", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const cancelled = await request(harness.baseUrl, "/v1/sessions/session-1/cancel", { method: "POST", token: paired.token });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(cancelled.body, { accepted: true });
    assert.deepEqual(harness.bridge.cancelCalls, ["session-1"]);

    const renamed = await request(harness.baseUrl, "/v1/sessions/session-1/rename", { method: "POST", token: paired.token, body: { title: "全新标题" } });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.title, "全新标题");
    assert.equal(renamed.body.seq, 42);
    assert.deepEqual(harness.bridge.renameCalls.at(-1), { sessionId: "session-1", title: "全新标题" });

    const blankTitle = await request(harness.baseUrl, "/v1/sessions/session-1/rename", { method: "POST", token: paired.token, body: { title: "   " } });
    assert.equal(blankTitle.status, 400);

    const selected = await request(harness.baseUrl, "/v1/sessions/session-1/model", {
      method: "POST",
      token: paired.token,
      body: { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" }
    });
    assert.equal(selected.status, 200);
    assert.deepEqual(selected.body.selected, { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" });
    assert.deepEqual(harness.bridge.modelCalls.at(-1).selection, { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" });

    const catalog = await request(harness.baseUrl, "/v1/models", { token: paired.token });
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.default.model, "deepseek-v4.1-flash");
  });
});

test("out-of-catalog model selection is 400 invalid-argument, not 500", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const invalidSelections = [
      { provider: "no-such-provider", model: "x" },
      { provider: "opencode-go", model: "no-such-model" }
    ];
    for (const selection of invalidSelections) {
      const rejected = await request(harness.baseUrl, "/v1/sessions/session-1/model", { method: "POST", token: paired.token, body: selection });
      assert.equal(rejected.status, 400, JSON.stringify(selection));
      assert.equal(rejected.body.error.code, "invalid-argument");
      assert.match(rejected.body.error.message, /Select an available model/);
    }
    const accepted = await request(harness.baseUrl, "/v1/sessions/session-1/model", {
      method: "POST",
      token: paired.token,
      body: { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" }
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.selected.model, "deepseek-v4.1-flash");
  });
});

test("unknown sessions map to 404 session-not-found, never 500 or 200", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const unknown = "/v1/sessions/session-verifier-missing";
    const cases = [
      { method: "POST", path: unknown + "/prompt", body: { requestId: "req-missing", content: [{ type: "text", text: "hi" }] } },
      { method: "POST", path: unknown + "/cancel", body: {} },
      { method: "POST", path: unknown + "/rename", body: { title: "x" } },
      { method: "POST", path: unknown + "/model", body: { provider: "p", model: "m" } },
      { method: "GET", path: unknown + "/history" },
      { method: "POST", path: unknown + "/open", body: { maxMessages: 5 } }
    ];
    for (const testCase of cases) {
      const response = await request(harness.baseUrl, testCase.path, { method: testCase.method, token: paired.token, body: testCase.body });
      assert.equal(response.status, 404, testCase.method + " " + testCase.path + " -> " + response.status + " " + response.text);
      assert.equal(response.body.error.code, "session-not-found", testCase.method + " " + testCase.path);
    }
    // open() must reject before creating a subscription or a follow handle.
    assert.equal(harness.bridge.follows.size, 0);
  });
});

test("device listing and deletion are consistent", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const listed = await request(harness.baseUrl, "/v1/devices", { token: paired.token });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.items.length, 1);
    assert.equal(listed.body.items[0].current, true);
    const removed = await request(harness.baseUrl, "/v1/devices/" + paired.deviceId, { method: "DELETE", token: paired.token });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { removed: true });
    const afterwards = await request(harness.baseUrl, "/v1/host", { token: paired.token });
    assert.equal(afterwards.status, 401);
  });
});

test("unknown endpoints, wrong methods, and oversized bodies fail cleanly", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const unknown = await request(harness.baseUrl, "/v1/nope", { token: paired.token });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, "invalid-argument");
    const wrongMethod = await request(harness.baseUrl, "/v1/health", { method: "DELETE" });
    assert.equal(wrongMethod.status, 405);
    const options = await fetch(harness.baseUrl + "/v1/host", { method: "OPTIONS" });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get("access-control-allow-origin"), "*");
    const oversized = await request(harness.baseUrl, "/v1/pair/start", {
      method: "POST",
      rawBody: JSON.stringify({ pubKey: "x", padding: "x".repeat(70 * 1024) })
    });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.body.error.code, "invalid-argument");
  });
});

test("session.added and session.status broadcasts reach the device stream", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const { openSse } = await import("./helpers/harness.mjs");
    const sse = await openSse(harness.baseUrl, paired.token);
    try {
      const row = makeSessionRow({ sessionId: "session-new", title: "新会话" });
      harness.bridge.emitSessionAdded(row);
      const added = await sse.waitFor("session.added");
      assert.equal(added.data.row.sessionId, "session-new");
      harness.bridge.emitSessionStatus({ sessionId: "session-new", running: true, active: true });
      const status = await sse.waitFor("session.status");
      assert.deepEqual(status.data, { sessionId: "session-new", running: true, active: true });
      // DSH's status event may omit active; keep the last known availability instead of false.
      harness.bridge.emitSessionStatus({ sessionId: "session-new", running: false });
      const idle = await sse.waitFor("session.status");
      assert.deepEqual(idle.data, { sessionId: "session-new", running: false, active: true });
      harness.bridge.emitSessionRemoved("session-new");
      const removed = await sse.waitFor("session.removed");
      assert.deepEqual(removed.data, { sessionId: "session-new" });
    } finally {
      await sse.close();
    }
  });
});

test("GET /v1/sessions/:id/commands lists the host's slash commands", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const listed = await request(harness.baseUrl, "/v1/sessions/session-1/commands", { token: paired.token });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.items.map((item) => item.name), ["compact", "permission"]);
    assert.equal(listed.body.items[0].description, "Compact the conversation history");
    assert.deepEqual(harness.bridge.commandCatalogCalls, ["session-1"]);
    const missing = await request(harness.baseUrl, "/v1/sessions/session-nope/commands", { token: paired.token });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "session-not-found");
  });
});

test("POST /v1/sessions/:id/command executes a line and validates the body", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    const ran = await request(harness.baseUrl, "/v1/sessions/session-1/command", {
      method: "POST",
      token: paired.token,
      body: { line: "/compact" }
    });
    assert.equal(ran.status, 200);
    assert.deepEqual(ran.body, { matched: true, executed: true, commandId: "cmd-fake-1", result: { kind: "success", text: "done" } });
    assert.deepEqual(harness.bridge.commandCalls, [{ sessionId: "session-1", line: "/compact" }]);

    // An unknown name is DSH's own admission miss, not a transport failure.
    const unknown = await request(harness.baseUrl, "/v1/sessions/session-1/command", {
      method: "POST",
      token: paired.token,
      body: { line: "/nope now" }
    });
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.body, { matched: false, executed: false });

    for (const body of [{}, { line: "compact" }, { line: "/" }, { line: 42 }]) {
      const bad = await request(harness.baseUrl, "/v1/sessions/session-1/command", { method: "POST", token: paired.token, body });
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.equal(bad.body.error.code, "invalid-argument");
    }
    assert.equal(harness.bridge.commandCalls.length, 2);
  });
});

test("POST /v1/presence records foreground presence for the calling device", async () => {
  await withHarness({}, async (harness) => {
    const paired = await pairDevice(harness);
    assert.equal(harness.runtime.foregroundClientCount(), 0, "no app has reported yet");

    const on = await request(harness.baseUrl, "/v1/presence", { method: "POST", token: paired.token, body: { foreground: true } });
    assert.equal(on.status, 200);
    assert.deepEqual(on.body, { ok: true, foreground: true });
    assert.equal(harness.runtime.foregroundClientCount(), 1);

    const off = await request(harness.baseUrl, "/v1/presence", { method: "POST", token: paired.token, body: { foreground: false } });
    assert.equal(off.status, 200);
    assert.deepEqual(off.body, { ok: true, foreground: false });
    assert.equal(harness.runtime.foregroundClientCount(), 0, "a backgrounded app must not own prompts");

    const anonymous = await request(harness.baseUrl, "/v1/presence", { method: "POST", body: { foreground: true } });
    assert.equal(anonymous.status, 401);
  });
});
