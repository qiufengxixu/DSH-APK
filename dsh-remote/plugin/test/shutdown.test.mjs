/**
 * "Shut down the computer" from the phone: the per-platform plan, the detached
 * helper spawn, and the POST /v1/host/shutdown route.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { pairDevice, request, startHarness } from "./helpers/harness.mjs";
import { createRestartController, planReboot, planShutdown } from "../src/net/restart.mjs";

test("Windows shuts down with the system shutdown.exe", () => {
  const plan = planShutdown({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, cwd: "C:\\Users\\me" });
  assert.equal(plan.mode, "shutdown");
  assert.equal(plan.command, "C:\\Windows\\System32\\shutdown.exe");
  assert.deepEqual(plan.args, ["/s", "/t", "0"]);
  assert.deepEqual(plan.killPids, []);
  assert.ok(plan.delayMs >= 1000, "the HTTP response must have time to flush");
});

test("macOS asks System Events to shut down", () => {
  const plan = planShutdown({ platform: "darwin", env: {}, cwd: "/Users/me" });
  assert.equal(plan.command, "/usr/bin/osascript");
  assert.equal(plan.args[0], "-e");
  assert.match(plan.args[1], /System Events/);
  assert.match(plan.args[1], /shut down/);
});

test("Linux uses systemctl when systemd is running and shutdown otherwise", () => {
  const systemd = planShutdown({ platform: "linux", env: {}, cwd: "/home/me", hasSystemd: true });
  assert.equal(systemd.command, "systemctl");
  assert.deepEqual(systemd.args, ["poweroff"]);
  const classic = planShutdown({ platform: "linux", env: {}, cwd: "/home/me", hasSystemd: false });
  assert.equal(classic.command, "shutdown");
  assert.deepEqual(classic.args, ["-h", "now"]);
});

test("an unsupported platform cannot shut down", () => {
  assert.equal(planShutdown({ platform: "freebsd", env: {}, cwd: "/" }), null);
});

test("reboot uses the matching command on each platform", () => {
  const win = planReboot({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, cwd: "C:\\Users\\me" });
  assert.equal(win.mode, "reboot");
  assert.equal(win.command, "C:\\Windows\\System32\\shutdown.exe");
  assert.deepEqual(win.args, ["/r", "/t", "0"]);
  const mac = planReboot({ platform: "darwin", env: {}, cwd: "/Users/me" });
  assert.equal(mac.command, "/usr/bin/osascript");
  assert.match(mac.args[1], /restart/);
  const systemd = planReboot({ platform: "linux", env: {}, cwd: "/home/me", hasSystemd: true });
  assert.deepEqual(systemd.args, ["reboot"]);
  const classic = planReboot({ platform: "linux", env: {}, cwd: "/home/me", hasSystemd: false });
  assert.deepEqual(classic.args, ["-r", "now"]);
  assert.equal(planReboot({ platform: "freebsd", env: {}, cwd: "/" }), null);
});

test("the shutdown controller spawns the detached helper once", () => {
  const calls = [];
  const child = new EventEmitter();
  child.unref = () => {};
  const plan = planShutdown({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, cwd: "C:\\Users\\me" });
  const controller = createRestartController({
    plan,
    label: "shutdown",
    execPath: "C:\\node\\node.exe",
    env: {},
    versions: { node: "24" },
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return child;
    }
  });
  assert.equal(controller.available(), true);
  assert.equal(controller.mode(), "shutdown");
  assert.deepEqual(controller.request(), { ok: true, pending: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], "-e");
  assert.equal(calls[0].options.detached, true);
  const embedded = JSON.parse(calls[0].options.env.DSH_REMOTE_RESTART_PLAN);
  assert.equal(embedded.mode, "shutdown");
  assert.equal(embedded.command, "C:\\Windows\\System32\\shutdown.exe");
  assert.deepEqual(controller.request(), { ok: true, pending: true });
  assert.equal(calls.length, 1, "a second tap must not schedule a second shutdown");
});

test("the shutdown route needs a device token and confirm: true", async () => {
  let requests = 0;
  const harness = await startHarness({
    shutdown: {
      available: () => true,
      request: () => {
        requests += 1;
        return { ok: true, pending: false };
      }
    }
  });
  try {
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.shutdown, true);
    const anonymous = await request(harness.baseUrl, "/v1/host/shutdown", {
      method: "POST",
      body: { confirm: true }
    });
    assert.equal(anonymous.status, 401);
    const paired = await pairDevice(harness);
    const unconfirmed = await request(harness.baseUrl, "/v1/host/shutdown", {
      method: "POST",
      token: paired.token,
      body: {}
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal(unconfirmed.body.error.code, "invalid-argument");
    assert.equal(requests, 0);
    const answer = await request(harness.baseUrl, "/v1/host/shutdown", {
      method: "POST",
      token: paired.token,
      body: { confirm: true }
    });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { ok: true, pending: false });
    assert.equal(requests, 1);
  } finally {
    await harness.close();
  }
});

test("a host without shutdown support rejects the route with feature-unavailable", async () => {
  const harness = await startHarness();
  try {
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.shutdown, false);
    const paired = await pairDevice(harness);
    const answer = await request(harness.baseUrl, "/v1/host/shutdown", {
      method: "POST",
      token: paired.token,
      body: { confirm: true }
    });
    assert.equal(answer.status, 503);
    assert.equal(answer.body.error.code, "feature-unavailable");
  } finally {
    await harness.close();
  }
});

test("the reboot route needs a device token and confirm: true", async () => {
  let requests = 0;
  const harness = await startHarness({
    reboot: {
      available: () => true,
      request: () => {
        requests += 1;
        return { ok: true, pending: false };
      }
    }
  });
  try {
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.reboot, true);
    const anonymous = await request(harness.baseUrl, "/v1/host/reboot", {
      method: "POST",
      body: { confirm: true }
    });
    assert.equal(anonymous.status, 401);
    const paired = await pairDevice(harness);
    const unconfirmed = await request(harness.baseUrl, "/v1/host/reboot", {
      method: "POST",
      token: paired.token,
      body: {}
    });
    assert.equal(unconfirmed.status, 400);
    const answer = await request(harness.baseUrl, "/v1/host/reboot", {
      method: "POST",
      token: paired.token,
      body: { confirm: true }
    });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { ok: true, pending: false });
    assert.equal(requests, 1);
  } finally {
    await harness.close();
  }
});
