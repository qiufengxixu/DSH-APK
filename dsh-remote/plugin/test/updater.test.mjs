import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  compareVersions,
  createPluginUpdater,
  extractTarGz,
  parseChecksums
} from "../src/update/updater.mjs";

function tarHeader(name, size) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

/** Build a `.tgz` laid out like `npm pack` output (package/... files). */
function makePackageTgz(files) {
  const blocks = [];
  for (const [name, content] of files) {
    const data = Buffer.from(content);
    blocks.push(tarHeader(name, data.length));
    blocks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function responseOf(body, init = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
  };
}

function releaseFetch({ version, tgz, sums }) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/releases/latest")) {
      return responseOf({
        assets: [
          { name: "dsh-remote-harness-" + version + ".tgz", browser_download_url: "https://example.test/plugin.tgz" },
          { name: "SHA256SUMS.txt", browser_download_url: "https://example.test/SHA256SUMS.txt" }
        ]
      });
    }
    if (url.endsWith("/plugin.tgz")) return responseOf(tgz);
    if (url.endsWith("/SHA256SUMS.txt")) return responseOf(sums);
    return responseOf("", { ok: false, status: 404 });
  };
  return { fetchImpl, calls };
}

async function makePluginDir(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const pluginRoot = join(root, "some", "custom", "place", "dsh-remote-harness");
  await mkdir(join(pluginRoot, "src"), { recursive: true });
  await writeFile(join(pluginRoot, "package.json"), JSON.stringify({ name: "dsh-remote-harness", version: "0.3.49" }));
  await writeFile(join(pluginRoot, "src", "index.mjs"), "old");
  await writeFile(join(pluginRoot, "devices.json"), "KEEP-ME");
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  return { root, pluginRoot, dataDir };
}

test("compareVersions and parseChecksums behave", () => {
  assert.ok(compareVersions("0.3.50", "0.3.49") > 0);
  assert.equal(compareVersions("0.3.50", "0.3.50"), 0);
  assert.ok(compareVersions("0.4.0", "0.3.99") > 0);
  const sums = parseChecksums("ABC".toLowerCase().repeat(1) + "0".repeat(61) + "  plugin.tgz\nnot a line\n");
  assert.equal(sums.get("plugin.tgz"), "abc" + "0".repeat(61));
});

test("a blocked GitHub API falls back to the mirror", async () => {
  const { root, pluginRoot, dataDir } = await makePluginDir("dsh-updater-mirror-");
  const tgz = makePackageTgz(new Map([
    ["package/package.json", JSON.stringify({ name: "dsh-remote-harness", version: "0.3.50" })],
    ["package/src/index.mjs", "new"],
  ]));
  const sums = sha256(tgz) + "  dsh-remote-harness-0.3.50.tgz\n";
  const apiUrl = "https://api.github.com/repos/qiufengxixu/dsh-remote-alt/releases/latest";
  const mirror = "https://gh-proxy.com/";
  const tgzUrl = "https://github.com/qiufengxixu/dsh-remote-alt/releases/download/v0.3.50/dsh-remote-harness-0.3.50.tgz";
  const sumsUrl = "https://github.com/qiufengxixu/dsh-remote-alt/releases/download/v0.3.50/SHA256SUMS.txt";
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === apiUrl) return responseOf("", { ok: false, status: 403 });
    if (url === mirror + apiUrl) {
      return responseOf({
        assets: [
          { name: "dsh-remote-harness-0.3.50.tgz", browser_download_url: tgzUrl },
          { name: "SHA256SUMS.txt", browser_download_url: sumsUrl },
        ],
      });
    }
    if (url === tgzUrl) return responseOf("", { ok: false, status: 403 });
    if (url === mirror + tgzUrl) return responseOf(tgz);
    if (url === sumsUrl) return responseOf("", { ok: false, status: 403 });
    if (url === mirror + sumsUrl) return responseOf(sums);
    return responseOf("", { ok: false, status: 404 });
  };
  const updater = createPluginUpdater({
    pluginRoot, dataDir, currentVersion: "0.3.49", fetchImpl, now: () => 1000, intervalMs: 1,
  });
  try {
    const status = await updater.checkNow();
    assert.equal(status.state, "restart-required");
    assert.equal(status.latestVersion, "0.3.50");
    assert.ok(calls.includes(mirror + apiUrl), "mirror API was tried");
    assert.equal(await readFile(join(pluginRoot, "src", "index.mjs"), "utf8"), "new");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("when both API endpoints fail, the release page and expanded assets are parsed", async () => {
  const { root, pluginRoot, dataDir } = await makePluginDir("dsh-updater-html-");
  const tgz = makePackageTgz(new Map([
    ["package/package.json", JSON.stringify({ name: "dsh-remote-harness", version: "0.3.50" })],
    ["package/src/index.mjs", "from-html"],
  ]));
  const sums = sha256(tgz) + "  dsh-remote-harness-0.3.50.tgz\n";
  const apiUrl = "https://api.github.com/repos/qiufengxixu/dsh-remote-alt/releases/latest";
  const pageUrl = "https://github.com/qiufengxixu/dsh-remote-alt/releases/latest";
  const assetsUrl = "https://github.com/qiufengxixu/dsh-remote-alt/releases/expanded_assets/v0.3.50";
  const tgzUrl = "https://github.com/qiufengxixu/dsh-remote-alt/releases/download/v0.3.50/dsh-remote-harness-0.3.50.tgz";
  const sumsUrl = "https://github.com/qiufengxixu/dsh-remote-alt/releases/download/v0.3.50/SHA256SUMS.txt";
  const fetchImpl = async (url) => {
    if (url.includes("/api.github.com/")) return responseOf("", { ok: false, status: 403 });
    if (url === pageUrl) return responseOf('<a href="/qiufengxixu/dsh-remote-alt/releases/tag/v0.3.50">v0.3.50</a>');
    if (url === assetsUrl) {
      return responseOf(
        '<a href="/qiufengxixu/dsh-remote-alt/releases/download/v0.3.50/dsh-remote-harness-0.3.50.tgz">tgz</a>' +
        '<a href="/qiufengxixu/dsh-remote-alt/releases/download/v0.3.50/SHA256SUMS.txt">sums</a>',
      );
    }
    if (url === tgzUrl) return responseOf(tgz);
    if (url === sumsUrl) return responseOf(sums);
    return responseOf("", { ok: false, status: 404 });
  };
  const updater = createPluginUpdater({
    pluginRoot, dataDir, currentVersion: "0.3.49", fetchImpl, now: () => 1000, intervalMs: 1,
  });
  try {
    const status = await updater.checkNow();
    assert.equal(status.state, "restart-required");
    assert.equal(status.latestVersion, "0.3.50");
    assert.equal(await readFile(join(pluginRoot, "src", "index.mjs"), "utf8"), "from-html");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a newer release is downloaded, verified and written over the loaded plugin directory", async () => {
  const { root, pluginRoot, dataDir } = await makePluginDir("dsh-updater-update-");
  const tgz = makePackageTgz(new Map([
    ["package/package.json", JSON.stringify({ name: "dsh-remote-harness", version: "0.3.50" })],
    ["package/src/index.mjs", "new"],
    ["package/src/extra.txt", "added"]
  ]));
  const sums = sha256(tgz) + "  dsh-remote-harness-0.3.50.tgz\n";
  const { fetchImpl } = releaseFetch({ version: "0.3.50", tgz, sums });
  const updater = createPluginUpdater({
    pluginRoot,
    dataDir,
    currentVersion: "0.3.49",
    fetchImpl,
    now: () => 1000,
    intervalMs: 1
  });
  try {
    const status = await updater.checkNow();
    assert.equal(status.state, "restart-required");
    assert.equal(status.restartRequired, true);
    assert.equal(status.latestVersion, "0.3.50");
    assert.equal(status.available, true);
    assert.equal(await readFile(join(pluginRoot, "src", "index.mjs"), "utf8"), "new");
    assert.equal(await readFile(join(pluginRoot, "src", "extra.txt"), "utf8"), "added");
    assert.equal(JSON.parse(await readFile(join(pluginRoot, "package.json"), "utf8")).version, "0.3.50");
    // Runtime data that lives beside the code must survive the update.
    assert.equal(await readFile(join(pluginRoot, "devices.json"), "utf8"), "KEEP-ME");
    // The throttle record is written for the next DSH start.
    assert.equal(JSON.parse(await readFile(join(dataDir, "update-check.json"), "utf8")).latestVersion, "0.3.50");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a checksum mismatch leaves the installed plugin untouched", async () => {
  const { root, pluginRoot, dataDir } = await makePluginDir("dsh-updater-badsum-");
  const tgz = makePackageTgz(new Map([
    ["package/package.json", JSON.stringify({ name: "dsh-remote-harness", version: "0.3.50" })],
    ["package/src/index.mjs", "new"]
  ]));
  const sums = "0".repeat(64) + "  dsh-remote-harness-0.3.50.tgz\n";
  const { fetchImpl } = releaseFetch({ version: "0.3.50", tgz, sums });
  const updater = createPluginUpdater({
    pluginRoot,
    dataDir,
    currentVersion: "0.3.49",
    fetchImpl,
    now: () => 1000
  });
  try {
    const status = await updater.checkNow();
    assert.equal(status.state, "error");
    assert.match(status.message, /校验失败/);
    assert.equal(await readFile(join(pluginRoot, "src", "index.mjs"), "utf8"), "old");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an equal version is up to date and downloads nothing", async () => {
  const { root, pluginRoot, dataDir } = await makePluginDir("dsh-updater-same-");
  const tgz = makePackageTgz(new Map([["package/package.json", JSON.stringify({ name: "dsh-remote-harness", version: "0.3.49" })]]));
  const { fetchImpl, calls } = releaseFetch({ version: "0.3.49", tgz, sums: sha256(tgz) + "  x\n" });
  const updater = createPluginUpdater({ pluginRoot, dataDir, currentVersion: "0.3.49", fetchImpl, now: () => 1000 });
  try {
    const status = await updater.checkNow();
    assert.equal(status.state, "up-to-date");
    assert.equal(status.available, false);
    assert.equal(calls.some((url) => url.endsWith("/plugin.tgz")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("update check failures are reported, not thrown", async () => {
  const { root, pluginRoot, dataDir } = await makePluginDir("dsh-updater-fail-");
  const updater = createPluginUpdater({
    pluginRoot,
    dataDir,
    currentVersion: "0.3.49",
    fetchImpl: async () => { throw new Error("offline"); },
    now: () => 1000
  });
  try {
    const status = await updater.checkNow();
    assert.equal(status.state, "error");
    assert.match(status.message, /offline/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("autoUpdate: false disables the updater", async () => {
  const { root, pluginRoot, dataDir } = await makePluginDir("dsh-updater-off-");
  let called = 0;
  const updater = createPluginUpdater({
    pluginRoot,
    dataDir,
    currentVersion: "0.3.49",
    enabled: false,
    fetchImpl: async () => { called += 1; return responseOf({}); }
  });
  try {
    const status = await updater.checkNow();
    assert.equal(status.state, "disabled");
    assert.equal(called, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extractTarGz rejects entries that escape the destination", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-updater-tar-"));
  const tgz = makePackageTgz(new Map([["package/../../escape.txt", "bad"]]));
  try {
    await assert.rejects(() => extractTarGz(tgz, join(root, "out")), /越界/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
