/**
 * Self-update for the dsh-remote host plugin.
 *
 * The plugin checks the fork's latest GitHub Release for a newer
 * `dsh-remote-harness-<version>.tgz`, downloads it, verifies its SHA-256
 * against the release's `SHA256SUMS.txt` and replaces the files that came
 * from the plugin package in the *currently running* plugin directory.
 * The running process keeps executing the old modules; the new version takes
 * effect the next time DSH (and with it the plugin) starts.
 *
 * Why the plugin directory is discovered at runtime: users install the plugin
 * in different places (DSH plugin page → a profile's node_modules, the
 * install.mjs script → <DSH_HOME>/plugins/dsh-remote, or a manually unpacked
 * tgz). `PLUGIN_ROOT` comes from `import.meta.url`, so the updater always
 * writes back to the copy that is actually loaded, and only overwrites files
 * present in the new package. Runtime data that lives next to the code
 * (pairing.json, devices.json, host-key.json, …) is left untouched.
 */
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";

/** GitHub repository whose Releases carry the plugin package. */
export const DEFAULT_UPDATE_REPO = "qiufengxixu/dsh-remote-alt";
/** Check every six hours while DSH stays open. */
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Wait a little after start-up so the listener comes up first. */
export const UPDATE_FIRST_DELAY_MS = 30 * 1000;
const PACKAGE_NAME = "dsh-remote-harness";
const ASSET_PATTERN = /^dsh-remote-harness-(\d+\.\d+\.\d+)\.tgz$/;
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;
const API_HEADERS = { Accept: "application/vnd.github+json" };
/**
 * GitHub 在国内经常连不上（api.github.com 超时/403）。直接地址失败后依次试这些
 * GitHub 加速前缀；它们只是把同一路径转发给 github.com，校验值仍然由本地比对。
 */
const MIRROR_PREFIXES = ["https://gh-proxy.com/", "https://ghproxy.net/", "https://ghfast.top/"];

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? ""));
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compare dotted numeric versions; returns <0, 0 or >0. */
export function compareVersions(a, b) {
  const left = parseVersion(a) ?? [0, 0, 0];
  const right = parseVersion(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex").toLowerCase();
}

/** Read `"<version>  <filename>"` lines from a SHA256SUMS.txt body. */
export function parseChecksums(text) {
  const out = new Map();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match !== null) out.set(match[2], match[1].toLowerCase());
  }
  return out;
}

/**
 * Extract a `.tgz` into `destDir` using only Node built-ins. Only regular
 * files and directories are written; paths escaping `destDir` are rejected.
 * A leading `package/` component (npm pack layout) is stripped.
 */
export async function extractTarGz(gzBuffer, destDir) {
  const tar = gunzipSync(gzBuffer);
  const root = resolve(destDir);
  await mkdir(root, { recursive: true });
  let offset = 0;
  let pendingName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const sizeField = header.subarray(124, 136).toString("ascii").replace(/\0/g, " ").trim();
    const size = sizeField.length === 0 ? 0 : Number.parseInt(sizeField, 8);
    if (!Number.isFinite(size) || size < 0) throw new Error("tar 包格式无效");
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error("tar 包不完整");
    offset = dataStart + Math.ceil(size / 512) * 512;
    const data = tar.subarray(dataStart, dataEnd);

    // GNU long name / pax extended header: remember the name of the next entry.
    if (type === "L") {
      pendingName = data.toString("utf8").replace(/\0+$/s, "");
      continue;
    }
    if (type === "x") {
      for (const record of data.toString("utf8").split("\n")) {
        const match = /^\d+ path=(.*)$/.exec(record);
        if (match !== null) pendingName = match[1];
      }
      continue;
    }

    const entryName = pendingName ?? (prefix.length > 0 ? prefix + "/" + rawName : rawName);
    pendingName = null;
    if (entryName.length === 0) continue;

    let clean = entryName.replace(/\\/g, "/").replace(/^\.\//, "");
    if (clean === "package") continue;
    if (clean.startsWith("package/")) clean = clean.slice("package/".length);
    if (clean.length === 0) continue;
    const target = resolve(root, clean);
    if (target !== root && !target.startsWith(root + sep)) throw new Error("tar 包包含越界路径：" + entryName);

    if (type === "5") {
      await mkdir(target, { recursive: true });
      continue;
    }
    if (type !== "0" && type !== "\0" && type !== "7") continue; // skip links and special files
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }
}

async function listFiles(root, current = root, out = []) {
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      await listFiles(root, full, out);
    } else if (entry.isFile()) {
      out.push(relative(root, full));
    }
  }
  return out;
}

/**
 * Replace the plugin files in `pluginRoot` with the contents of `sourceRoot`.
 * Files not present in the new package (runtime data such as pairing.json)
 * are left in place. On any write error the previous files are restored.
 */
async function applyPackage(sourceRoot, pluginRoot) {
  let current;
  try {
    current = JSON.parse(await readFile(join(pluginRoot, "package.json"), "utf8"));
  } catch {
    throw new Error("找不到当前插件目录的 package.json：" + pluginRoot);
  }
  if (current?.name !== PACKAGE_NAME) {
    throw new Error("当前插件目录不是 " + PACKAGE_NAME + "：" + pluginRoot);
  }

  const files = await listFiles(sourceRoot);
  const backupRoot = await mkdtemp(join(tmpdir(), "dsh-remote-update-backup-"));
  const existed = new Set();
  try {
    for (const rel of files) {
      const target = join(pluginRoot, rel);
      try {
        const info = await stat(target);
        if (info.isFile()) {
          await mkdir(dirname(join(backupRoot, rel)), { recursive: true });
          await cp(target, join(backupRoot, rel));
          existed.add(rel);
        }
      } catch {
        // New file in this version - nothing to back up.
      }
    }
    try {
      for (const rel of files) {
        const target = join(pluginRoot, rel);
        await mkdir(dirname(target), { recursive: true });
        await cp(join(sourceRoot, rel), target);
      }
    } catch (error) {
      for (const rel of files) {
        const target = join(pluginRoot, rel);
        try {
          if (existed.has(rel)) {
            await cp(join(backupRoot, rel), target);
          } else {
            await rm(target, { force: true });
          }
        } catch {
          // Best-effort rollback; the original error below is what matters.
        }
      }
      throw new Error("写入插件目录失败（可能没有写入权限）：" + (error?.message ?? error));
    }
  } finally {
    await rm(backupRoot, { recursive: true, force: true });
  }
}

/**
 * @param {{pluginRoot: string, dataDir: string, currentVersion: string,
 *   repo?: string, logger?: object, now?: () => number, fetchImpl?: Function,
 *   enabled?: boolean, intervalMs?: number, firstDelayMs?: number}} options
 */
export function createPluginUpdater(options) {
  const pluginRoot = resolve(options.pluginRoot);
  const dataDir = resolve(options.dataDir);
  const currentVersion = String(options.currentVersion ?? "0.0.0");
  const repo = typeof options.repo === "string" && options.repo.length > 0 ? options.repo : DEFAULT_UPDATE_REPO;
  const logger = options.logger;
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const enabled = options.enabled !== false;
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : UPDATE_CHECK_INTERVAL_MS;
  const firstDelayMs = Number.isFinite(options.firstDelayMs) && options.firstDelayMs >= 0 ? options.firstDelayMs : UPDATE_FIRST_DELAY_MS;
  const recordFile = join(dataDir, "update-check.json");

  const status = {
    enabled,
    currentVersion,
    latestVersion: null,
    available: false,
    state: enabled ? "idle" : "disabled",
    message: "",
    checkedAt: null,
    restartRequired: false
  };
  let inflight = null;
  let timer = null;
  let stopped = false;

  function snapshot() {
    return { ...status };
  }

  async function saveRecord() {
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(recordFile, JSON.stringify({ checkedAt: status.checkedAt, latestVersion: status.latestVersion }), "utf8");
    } catch {
      // Throttle bookkeeping is best-effort only.
    }
  }

  async function fetchBytes(url, timeoutMs) {
    if (typeof fetchImpl !== "function") throw new Error("当前环境不支持网络请求（缺少 fetch）");
    const init = { headers: { "User-Agent": "dsh-remote-plugin/" + currentVersion, ...API_HEADERS } };
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(timeoutMs);
    }
    const response = await fetchImpl(url, init);
    if (!response || !response.ok) throw new Error("HTTP " + (response?.status ?? "?"));
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_PACKAGE_BYTES) throw new Error("下载内容过大");
    return buffer;
  }

  /** 直接地址失败后走加速镜像；任何一次成功就返回。 */
  async function fetchBytesAny(url, timeoutMs) {
    let lastError = null;
    for (const candidate of [url, ...MIRROR_PREFIXES.map((prefix) => prefix + url)]) {
      try {
        return await fetchBytes(candidate, timeoutMs);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("下载失败");
  }

  /**
   * 查最新 Release。优先 GitHub API（直连 → 镜像），都失败再抓 Releases 页面
   * （直连 → 镜像）+ expanded_assets 片段解析附件；国内 API 被限流时仍能更新。
   */
  async function fetchReleaseInfo() {
    try {
      const raw = await fetchBytesAny("https://api.github.com/repos/" + repo + "/releases/latest", 15000);
      const release = JSON.parse(raw.toString("utf8"));
      const assets = Array.isArray(release?.assets) ? release.assets : [];
      if (assets.length > 0) return { assets };
    } catch {
      // API 不通：继续走页面解析。
    }
    const pageUrl = "https://github.com/" + repo + "/releases/latest";
    const page = (await fetchBytesAny(pageUrl, 12000)).toString("utf8");
    const tagMatch = /\/releases\/tag\/(v?\d+\.\d+\.\d+)/.exec(page);
    if (tagMatch === null) throw new Error("找不到最新 Release 的版本号");
    const tag = tagMatch[1];
    const assetsUrl = "https://github.com/" + repo + "/releases/expanded_assets/" + tag;
    const html = (await fetchBytesAny(assetsUrl, 12000)).toString("utf8");
    const assets = [];
    const linkPattern = /href="([^"]*\/releases\/download\/[^"]*\/([^"/]+))"/g;
    let match;
    while ((match = linkPattern.exec(html)) !== null) {
      const href = match[1];
      const name = match[2];
      if (!name.endsWith(".tgz") && name !== "SHA256SUMS.txt") continue;
      const url = href.startsWith("http") ? href : "https://github.com" + (href.startsWith("/") ? "" : "/") + href;
      assets.push({ name, browser_download_url: url });
    }
    if (assets.length === 0) throw new Error("Release 页面里没有找到插件包");
    return { assets };
  }

  async function downloadAndApply(assets, asset) {
    status.state = "downloading";
    let expected = null;
    const sumsAsset = assets.find((item) => item?.name === "SHA256SUMS.txt" && typeof item.browser_download_url === "string");
    if (sumsAsset !== undefined) {
      try {
        const sums = parseChecksums((await fetchBytesAny(sumsAsset.browser_download_url, 15000)).toString("utf8"));
        expected = sums.get(asset.name) ?? null;
      } catch (error) {
        logger?.warn?.("dsh remote: 读取 SHA256SUMS.txt 失败：" + (error?.message ?? error));
      }
    }
    const tgz = await fetchBytesAny(asset.browser_download_url, 60000);
    if (expected !== null && sha256Hex(tgz) !== expected) {
      throw new Error("插件包校验失败（SHA-256 不一致）");
    }
    if (expected === null) {
      logger?.warn?.("dsh remote: 更新包没有可用的 SHA-256 校验值，仅校验包内版本号");
    }

    const work = await mkdtemp(join(tmpdir(), "dsh-remote-update-"));
    try {
      await extractTarGz(tgz, work);
      let pkg;
      try {
        pkg = JSON.parse(await readFile(join(work, "package.json"), "utf8"));
      } catch {
        throw new Error("下载的插件包里没有 package.json");
      }
      if (pkg?.name !== PACKAGE_NAME) throw new Error("下载的包不是 " + PACKAGE_NAME);
      if (String(pkg?.version) !== asset.version) {
        throw new Error("下载的包版本号不一致（" + String(pkg?.version) + " ≠ " + asset.version + "）");
      }
      await applyPackage(work, pluginRoot);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** Check for a newer plugin release and, if found, download and apply it. */
  function checkNow() {
    if (!enabled) return Promise.resolve(snapshot());
    if (inflight !== null) return inflight;
    if (status.restartRequired) return Promise.resolve(snapshot());
    inflight = (async () => {
      status.state = "checking";
      status.message = "";
      try {
        const { assets } = await fetchReleaseInfo();
        const candidates = [];
        for (const asset of assets) {
          const match = ASSET_PATTERN.exec(String(asset?.name ?? ""));
          if (match !== null && typeof asset.browser_download_url === "string") {
            candidates.push({ version: match[1], name: asset.name, browser_download_url: asset.browser_download_url });
          }
        }
        candidates.sort((a, b) => compareVersions(a.version, b.version));
        const asset = candidates[candidates.length - 1];
        if (asset === undefined) throw new Error("最新 Release 里没有找到插件包");
        status.checkedAt = now();
        status.latestVersion = asset.version;
        status.available = compareVersions(asset.version, currentVersion) > 0;
        if (!status.available) {
          status.state = "up-to-date";
          logger?.debug?.("dsh remote: 插件已是最新（" + currentVersion + "）");
          return snapshot();
        }
        logger?.info?.("dsh remote: 发现插件更新 " + currentVersion + " → " + asset.version);
        await downloadAndApply(assets, asset);
        status.state = "restart-required";
        status.restartRequired = true;
        status.message = "已更新到 " + asset.version + "，重启 DSH 后生效";
        logger?.info?.("dsh remote: 插件已更新到 " + asset.version + "，重启 DSH 后生效");
      } catch (error) {
        status.state = "error";
        status.message = "检查更新失败：" + (error?.message ?? String(error));
        logger?.warn?.("dsh remote: " + status.message);
      } finally {
        inflight = null;
        await saveRecord();
      }
      return snapshot();
    })();
    return inflight;
  }

  function schedule(delay) {
    if (stopped || !enabled) return;
    timer = setTimeout(() => {
      timer = null;
      void checkNow().finally(() => schedule(intervalMs));
    }, Math.min(Math.max(0, delay), 0x7fffffff));
    timer.unref?.();
  }

  /** Start the background schedule (30 s after start, then every 6 h). */
  function start() {
    if (!enabled || stopped || timer !== null) return;
    void (async () => {
      let delay = firstDelayMs;
      try {
        const record = JSON.parse(await readFile(recordFile, "utf8"));
        const elapsed = now() - Number(record?.checkedAt ?? 0);
        if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < intervalMs) {
          delay = Math.max(firstDelayMs, intervalMs - elapsed);
        }
      } catch {
        // First run: use the normal delay.
      }
      schedule(delay);
    })();
  }

  function stop() {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return { currentVersion, enabled, checkNow, start, stop, snapshot };
}
