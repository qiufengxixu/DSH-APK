/**
 * Restart the DSH process that hosts this plugin.
 *
 * The plugin runs inside DSH's own process, so it cannot stop and respawn that
 * process from the inside: whoever kills it must outlive it. A tiny helper
 * (the same Node/Electron executable running an inline `-e` script) is spawned
 * detached; it waits for the HTTP response to flush, stops the DSH process
 * tree, and starts DSH again with the same executable and arguments.
 *
 * Nothing is written to disk: the helper source and its plan travel as a
 * command-line argument and an environment variable. No separate file has to
 * be installed on the computer — only this plugin and the app.
 *
 * Two launch shapes are handled:
 *   - DSH Desktop: this process is the Electron host child (IPC channel to the
 *     Electron main process). Restarting means stopping the main process and
 *     this host, then starting the Electron executable again.
 *   - DSH CLI / web: this process *is* DSH. Restarting means stopping it and
 *     starting the same executable with the same argv/execArgv.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Inline helper, run with `-e`. It must stay plain CommonJS (no imports) so it
 * works in both Node and Electron's Node mode.
 */
export const RESTART_HELPER = [
  'const { spawn } = require("node:child_process");',
  'let plan = {};',
  'try { plan = JSON.parse(process.env.DSH_REMOTE_RESTART_PLAN || "{}"); } catch { process.exit(0); }',
  'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
  'const alive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error) && error.code === "EPERM"; } };',
  'const stop = async (pid) => { if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return; try { process.kill(pid, "SIGTERM"); } catch {} for (let i = 0; i < 30; i += 1) { if (!alive(pid)) return; await sleep(50); } try { process.kill(pid, "SIGKILL"); } catch {} for (let i = 0; i < 10; i += 1) { if (!alive(pid)) return; await sleep(50); } };',
  '(async () => {',
  '  await sleep(Number.isFinite(plan.delayMs) ? plan.delayMs : 1500);',
  '  for (const pid of Array.isArray(plan.killPids) ? plan.killPids : []) await stop(pid);',
  '  await sleep(Number.isFinite(plan.relaunchDelayMs) ? plan.relaunchDelayMs : 800);',
  '  const env = { ...process.env };',
  '  const unset = (Array.isArray(plan.unsetEnv) ? plan.unsetEnv : []).map((name) => String(name).toLowerCase());',
  '  for (const key of Object.keys(env)) {',
  '    if (key === "DSH_REMOTE_RESTART_PLAN" || unset.includes(key.toLowerCase())) delete env[key];',
  '  }',
  '  try {',
  '    const child = spawn(plan.command, Array.isArray(plan.args) ? plan.args : [], { cwd: plan.cwd || undefined, env, detached: true, stdio: "ignore", windowsHide: true });',
  '    child.unref();',
  '  } catch {}',
  '})();'
].join("\n");

/**
 * Build the restart plan for this process, or null when it cannot be built.
 *
 * @param {{platform?: string, execPath?: string, argv?: string[], execArgv?: string[],
 *   env?: Record<string, string|undefined>, cwd?: string, pid?: number, ppid?: number,
 *   versions?: Record<string, string|undefined>, connected?: boolean}} [source]
 */
export function planRestart(source = {}) {
  const platform = typeof source.platform === "string" ? source.platform : process.platform;
  const execPath = typeof source.execPath === "string" ? source.execPath : process.execPath;
  const argv = Array.isArray(source.argv) ? source.argv : process.argv;
  const execArgv = Array.isArray(source.execArgv) ? source.execArgv : process.execArgv;
  const env = source.env ?? process.env;
  const cwd = typeof source.cwd === "string" && source.cwd.length > 0 ? source.cwd : process.cwd();
  const pid = Number.isInteger(source.pid) ? source.pid : process.pid;
  const ppid = Number.isInteger(source.ppid) ? source.ppid : process.ppid;
  const versions = source.versions ?? process.versions;
  const connected = typeof source.connected === "boolean"
    ? source.connected
    : typeof process.send === "function" && process.connected === true;
  if (typeof execPath !== "string" || execPath.length === 0) return null;

  const electron = typeof versions?.electron === "string" && versions.electron.length > 0;
  // Desktop host: Electron in Node mode, with an IPC channel to the Electron
  // main process. Stopping the main process and this host, then starting the
  // executable again, is exactly what the app menu's "Restart App and Host" does.
  if (electron && connected && Number.isInteger(ppid) && ppid > 1 && Number.isInteger(pid) && pid > 1) {
    // A Linux AppImage runs from a temporary mount that disappears with the
    // process; relaunch the .AppImage file itself when it is known.
    const appImage = platform === "linux" && typeof env.APPIMAGE === "string" && env.APPIMAGE.length > 0
      ? env.APPIMAGE
      : "";
    const command = appImage.length > 0 ? appImage : execPath;
    return {
      mode: "desktop",
      command,
      args: [],
      cwd: dirname(command),
      // The host runs with ELECTRON_RUN_AS_NODE=1; the relaunched app must not.
      unsetEnv: ["ELECTRON_RUN_AS_NODE", "ELECTRON_NO_ATTACH_CONSOLE"],
      killPids: [ppid, pid],
      delayMs: 1500,
      relaunchDelayMs: 800
    };
  }

  // CLI / web: restart this process with its own entry and flags.
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (argv.length < 2 || typeof argv[1] !== "string" || argv[1].length === 0) return null;
  return {
    mode: "cli",
    command: execPath,
    args: [...execArgv, ...argv.slice(1)],
    cwd,
    unsetEnv: [],
    killPids: [pid],
    delayMs: 1500,
    relaunchDelayMs: 800
  };
}

/**
 * A restart controller for one host process. `request()` spawns the detached
 * helper once; repeated calls while a restart is pending do not spawn another.
 *
 * @param {{plan?: object|null, source?: object, spawnImpl?: Function,
 *   execPath?: string, env?: Record<string,string|undefined>, logger?: object}} [options]
 */
export function createRestartController(options = {}) {
  const plan = options.plan === undefined ? planRestart(options.source ?? {}) : options.plan;
  const spawnImpl = typeof options.spawnImpl === "function" ? options.spawnImpl : spawn;
  const logger = options.logger;
  const execPath = typeof options.execPath === "string" ? options.execPath : process.execPath;
  const baseEnv = options.env ?? process.env;
  const electron = typeof (options.versions ?? process.versions)?.electron === "string";
  const label = typeof options.label === "string" && options.label.length > 0 ? options.label : "restart";
  let pending = false;

  return {
    /** True when this host can restart itself (desktop or CLI). */
    available() {
      return plan !== null && typeof plan === "object" &&
        typeof plan.command === "string" && plan.command.length > 0;
    },
    /** "desktop" | "cli" | null; shown in diagnostics only. */
    mode() {
      return plan !== null && typeof plan === "object" ? plan.mode ?? null : null;
    },
    isPending() {
      return pending;
    },
    /**
     * Spawn the helper and return immediately. The host is stopped by the
     * helper a moment later (after the HTTP response has been written).
     * @returns {{ok: boolean, pending?: boolean, error?: string}}
     */
    request() {
      if (plan === null || typeof plan !== "object") return { ok: false, error: "restart is not available" };
      if (pending) return { ok: true, pending: true };
      pending = true;
      try {
        const env = { ...baseEnv, DSH_REMOTE_RESTART_PLAN: JSON.stringify(plan) };
        // Electron's Node mode needs this for the helper itself; the helper
        // removes it again before starting the real DSH process.
        if (electron) env.ELECTRON_RUN_AS_NODE = "1";
        const child = spawnImpl(execPath, ["-e", RESTART_HELPER], {
          env,
          detached: true,
          stdio: "ignore",
          windowsHide: true
        });
        if (child !== null && typeof child === "object" && typeof child.on === "function") {
          child.on("error", (error) => {
            pending = false;
            logger?.warn?.("dsh-remote: restart helper failed: " + (error?.message ?? error));
          });
        }
        if (child !== null && typeof child === "object" && typeof child.unref === "function") child.unref();
        logger?.info?.("dsh-remote: " + label + " requested (" + plan.mode + " mode)");
        return { ok: true, pending: false };
      } catch (error) {
        pending = false;
        logger?.warn?.("dsh-remote: could not spawn the " + label + " helper: " + (error?.message ?? error));
        return { ok: false, error: "无法启动辅助进程" };
      }
    }
  };
}

/**
 * Build a plan that shuts the computer down or restarts it. It reuses the same
 * detached inline helper as the restart: the helper waits for the HTTP response
 * to flush, then runs the platform's power command. No extra files.
 *
 * @param {"shutdown"|"reboot"} action
 * @param {{platform?: string, env?: Record<string,string|undefined>,
 *   cwd?: string, hasSystemd?: boolean}} [source]
 */
function planPower(action, source = {}) {
  const platform = typeof source.platform === "string" ? source.platform : process.platform;
  const env = source.env ?? process.env;
  const cwd = typeof source.cwd === "string" && source.cwd.length > 0 ? source.cwd : process.cwd();
  const base = {
    mode: action,
    cwd,
    unsetEnv: [],
    killPids: [],
    delayMs: 1500,
    relaunchDelayMs: 0
  };
  if (platform === "win32") {
    const root = typeof env.SystemRoot === "string" && env.SystemRoot.length > 0 ? env.SystemRoot : "C:\\Windows";
    return {
      ...base,
      command: root + "\\System32\\shutdown.exe",
      args: [action === "reboot" ? "/r" : "/s", "/t", "0"]
    };
  }
  if (platform === "darwin") {
    return {
      ...base,
      command: "/usr/bin/osascript",
      args: ["-e", 'tell application "System Events" to ' + (action === "reboot" ? "restart" : "shut down")]
    };
  }
  if (platform === "linux") {
    const systemd = typeof source.hasSystemd === "boolean"
      ? source.hasSystemd
      : existsSync("/run/systemd/system");
    return systemd
      ? { ...base, command: "systemctl", args: [action === "reboot" ? "reboot" : "poweroff"] }
      : { ...base, command: "shutdown", args: [action === "reboot" ? "-r" : "-h", "now"] };
  }
  return null;
}

/** Plan for shutting the computer down. */
export function planShutdown(source = {}) {
  return planPower("shutdown", source);
}

/** Plan for restarting the computer. */
export function planReboot(source = {}) {
  return planPower("reboot", source);
}
