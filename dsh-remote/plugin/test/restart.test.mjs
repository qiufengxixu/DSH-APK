/**
 * Restarting DSH from the phone: the restart plan for desktop and CLI hosts,
 * the detached helper spawn, and the POST /v1/host/restart route.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { pairDevice, request, startHarness } from "./helpers/harness.mjs";
import { RESTART_HELPER, createRestartController, planRestart } from "../src/net/restart.mjs";

const WINDOWS_DESKTOP = {
  platform: "win32",
  execPath: "C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe",
  argv: [
    "C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe",
    "--expose-internals",
    "C:\\Program Files\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js",
    "C:\\Program Files\\DeepSeek Harness\\resources\\app.asar\\dsh",
    "C:\\Users\\me\\.dsh\\profiles\\desktop"
  ],
  execArgv: [],
  env: { ELECTRON_RUN_AS_NODE: "1", PATH: "C:\\Windows" },
  cwd: "C:\\Users\\me\\.dsh\\profiles\\desktop",
  pid: 100,
  ppid: 50,
  versions: { electron: "44.11.5", node: "24.22.3" },
  connected: true
};

test("a desktop host restarts the Electron main process and then itself", () => {
  const plan = planRestart(WINDOWS_DESKTOP);
  assert.equal(plan.mode, "desktop");
  assert.equal(plan.command, WINDOWS_DESKTOP.execPath);
  assert.deepEqual(plan.args, [], "the Electron main process is started without the host arguments");
  assert.deepEqual(plan.killPids, [50, 100], "main first, then the host child");
  assert.ok(plan.unsetEnv.includes("ELECTRON_RUN_AS_NODE"), "the relaunched app must not run as Node");
  assert.ok(plan.delayMs >= 1000, "the HTTP response must have time to flush");
});

test("macOS desktop uses the app executable and the same plan shape", () => {
  const plan = planRestart({
    ...WINDOWS_DESKTOP,
    platform: "darwin",
    execPath: "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
    env: { ELECTRON_RUN_AS_NODE: "1" }
  });
  assert.equal(plan.mode, "desktop");
  assert.equal(plan.command, "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness");
  assert.deepEqual(plan.args, []);
  assert.deepEqual(plan.killPids, [50, 100]);
});

test("a Linux AppImage restarts the AppImage file, not its temporary mount", () => {
  const plan = planRestart({
    ...WINDOWS_DESKTOP,
    platform: "linux",
    execPath: "/tmp/.mount_DSHxyz/deepseek-harness",
    env: { ELECTRON_RUN_AS_NODE: "1", APPIMAGE: "/home/me/Applications/DeepSeek-Harness.AppImage" }
  });
  assert.equal(plan.mode, "desktop");
  assert.equal(plan.command, "/home/me/Applications/DeepSeek-Harness.AppImage");
});

test("a CLI or web host restarts with the same executable, flags and arguments", () => {
  const plan = planRestart({
    platform: "linux",
    execPath: "/usr/bin/node",
    argv: ["/usr/bin/node", "/usr/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js", "web", "--port", "3000"],
    execArgv: ["--enable-source-maps"],
    env: { PATH: "/usr/bin" },
    cwd: "/home/me/project",
    pid: 77,
    ppid: 1,
    versions: { node: "24.22.3" },
    connected: false
  });
  assert.equal(plan.mode, "cli");
  assert.equal(plan.command, "/usr/bin/node");
  assert.deepEqual(plan.args, [
    "--enable-source-maps",
    "/usr/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js",
    "web",
    "--port",
    "3000"
  ]);
  assert.deepEqual(plan.killPids, [77]);
  assert.deepEqual(plan.unsetEnv, [], "Electron-as-Node CLIs must keep ELECTRON_RUN_AS_NODE");
});

test("a process without an entry script cannot be restarted", () => {
  const plan = planRestart({
    platform: "linux",
    execPath: "/usr/bin/node",
    argv: ["/usr/bin/node"],
    execArgv: [],
    env: {},
    pid: 77,
    ppid: 1,
    versions: { node: "24.22.3" },
    connected: false
  });
  assert.equal(plan, null);
});

test("the controller spawns one detached helper and ignores repeat requests", () => {
  const calls = [];
  const child = new EventEmitter();
  child.unref = () => {};
  const controller = createRestartController({
    source: WINDOWS_DESKTOP,
    execPath: WINDOWS_DESKTOP.execPath,
    env: { ...WINDOWS_DESKTOP.env },
    versions: WINDOWS_DESKTOP.versions,
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return child;
    }
  });
  assert.equal(controller.available(), true);
  assert.equal(controller.mode(), "desktop");
  const first = controller.request();
  assert.deepEqual(first, { ok: true, pending: false });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.command, WINDOWS_DESKTOP.execPath);
  assert.equal(call.args[0], "-e");
  assert.equal(call.args[1], RESTART_HELPER);
  assert.equal(call.options.detached, true);
  assert.equal(call.options.stdio, "ignore");
  assert.equal(call.options.env.ELECTRON_RUN_AS_NODE, "1", "the helper itself runs as Node");
  const plan = JSON.parse(call.options.env.DSH_REMOTE_RESTART_PLAN);
  assert.equal(plan.mode, "desktop");
  assert.deepEqual(plan.killPids, [50, 100]);
  assert.match(RESTART_HELPER, /plan\.command/, "the helper restarts the planned command");

  const second = controller.request();
  assert.deepEqual(second, { ok: true, pending: true });
  assert.equal(calls.length, 1, "a second tap must not spawn a second helper");
});

test("an unavailable controller never spawns anything", () => {
  let called = 0;
  const controller = createRestartController({
    plan: null,
    spawnImpl: () => {
      called += 1;
      return new EventEmitter();
    }
  });
  assert.equal(controller.available(), false);
  assert.deepEqual(controller.request(), { ok: false, error: "restart is not available" });
  assert.equal(called, 0);
});

test("the restart route needs a device token and calls the controller once", async () => {
  let requests = 0;
  const harness = await startHarness({
    restart: {
      available: () => true,
      request: () => {
        requests += 1;
        return { ok: true, pending: false };
      }
    }
  });
  try {
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.restart, true);
    const anonymous = await request(harness.baseUrl, "/v1/host/restart", { method: "POST", body: {} });
    assert.equal(anonymous.status, 401);
    assert.equal(requests, 0);
    const paired = await pairDevice(harness);
    const answer = await request(harness.baseUrl, "/v1/host/restart", {
      method: "POST",
      token: paired.token,
      body: {}
    });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { ok: true, pending: false });
    assert.equal(requests, 1);
  } finally {
    await harness.close();
  }
});

test("a host without restart support rejects the route with feature-unavailable", async () => {
  const harness = await startHarness();
  try {
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.restart, false);
    const paired = await pairDevice(harness);
    const answer = await request(harness.baseUrl, "/v1/host/restart", {
      method: "POST",
      token: paired.token,
      body: {}
    });
    assert.equal(answer.status, 503);
    assert.equal(answer.body.error.code, "feature-unavailable");
  } finally {
    await harness.close();
  }
});
