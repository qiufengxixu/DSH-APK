/**
 * app-update-core.ts - App 更新检测的纯逻辑：版本号比较、从 GitHub Release 里
 * 挑出最新的 APK 资产、请求最新 Release。
 *
 * 不 import React Native / Expo / AsyncStorage，`node --test` 可直接加载。
 *
 * 仓库固定为 `qiufengxixu/dsh-remote-alt`（和插件自动更新同一个仓库）。Release 里
 * 有 `dsh-remote-<版本>.apk`；没有 APK 资产时仍然提示版本更新，只是改为打开
 * Release 页面让用户自己下载。
 */

export const APP_UPDATE_REPO = 'qiufengxixu/dsh-remote-alt';
export const APP_UPDATE_API_URL = 'https://api.github.com/repos/' + APP_UPDATE_REPO + '/releases/latest';
export const APP_UPDATE_RELEASE_PAGE = 'https://github.com/' + APP_UPDATE_REPO + '/releases/latest';
/**
 * 国内网络经常连不上 api.github.com。直接地址失败时，用这些 GitHub 加速前缀
 * 访问同一路径（只读取公开的 Release 信息，不发送任何凭证）。
 */
export const APP_UPDATE_MIRROR_PREFIXES = [
  'https://gh-proxy.com/',
  'https://ghproxy.net/',
  'https://ghfast.top/',
  'https://ghproxy.cc/',
];
/** 自动检查间隔（和插件一样 6 小时；手动检查不受限制）。 */
export const APP_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Release 附件里的 App 包名。 */
export const APP_UPDATE_ASSET_PATTERN = /^dsh-remote-(\d+\.\d+\.\d+)\.apk$/;

/** 解析 `v1.2.3` / `1.2.3`（后面多余的 -beta 之类忽略）。 */
export function parseVersion(value: unknown): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? '').trim());
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** 比较两个版本号：<0 表示 a 旧，0 相同，>0 表示 a 新。 */
export function compareVersions(a: unknown, b: unknown): number {
  const left = parseVersion(a) ?? [0, 0, 0];
  const right = parseVersion(b) ?? [0, 0, 0];
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return 0;
}

export interface AppUpdateAsset {
  version: string;
  name: string;
  url: string;
  size?: number;
}

/** 从 Release 的 assets 里挑出版本最高的 App APK。 */
export function pickApkAsset(assets: unknown): AppUpdateAsset | undefined {
  if (!Array.isArray(assets)) return undefined;
  const candidates: AppUpdateAsset[] = [];
  for (const raw of assets) {
    if (raw === null || typeof raw !== 'object') continue;
    const asset = raw as Record<string, unknown>;
    const name = typeof asset.name === 'string' ? asset.name : '';
    const match = APP_UPDATE_ASSET_PATTERN.exec(name);
    if (match === null) continue;
    const url = typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '';
    if (url.length === 0) continue;
    const size = typeof asset.size === 'number' && Number.isFinite(asset.size) && asset.size > 0
      ? asset.size
      : undefined;
    candidates.push({ version: match[1]!, name, url, ...(size === undefined ? {} : { size }) });
  }
  candidates.sort((left, right) => compareVersions(left.version, right.version));
  return candidates[candidates.length - 1];
}

export interface LatestReleaseInfo {
  /** 最新版本（来自 APK 文件名，其次 tag_name）；认不出就是 undefined。 */
  latestVersion?: string;
  /** 是否比当前版本新。 */
  available: boolean;
  /** APK 直链（没有资产时只有 releaseUrl）。 */
  apk?: AppUpdateAsset;
  releaseUrl: string;
  releaseName?: string;
  notes?: string;
  publishedAt?: string;
}

function trimmed(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text.length === 0) return undefined;
  return text.length > max ? text.slice(0, max) : text;
}

/** 解析 `/releases/latest` 的 JSON，和当前版本比较。 */
export function readLatestRelease(release: unknown, currentVersion: unknown): LatestReleaseInfo {
  const record = release !== null && typeof release === 'object' && !Array.isArray(release)
    ? (release as Record<string, unknown>)
    : {};
  const apk = pickApkAsset(record.assets);
  const tagVersion = parseVersion(record.tag_name) === null ? undefined : String(record.tag_name).trim().replace(/^v/, '');
  const latestVersion = apk?.version ?? tagVersion;
  const releaseUrl = trimmed(record.html_url, 500) ?? APP_UPDATE_RELEASE_PAGE;
  return {
    ...(latestVersion === undefined ? {} : { latestVersion }),
    available: latestVersion !== undefined && compareVersions(latestVersion, currentVersion) > 0,
    ...(apk === undefined ? {} : { apk }),
    releaseUrl,
    ...(trimmed(record.name, 120) === undefined ? {} : { releaseName: trimmed(record.name, 120) }),
    ...(trimmed(record.body, 400) === undefined ? {} : { notes: trimmed(record.body, 400) }),
    ...(trimmed(record.published_at, 40) === undefined ? {} : { publishedAt: trimmed(record.published_at, 40) }),
  };
}

export interface FetchReleaseOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  mirrors?: string[];
}

async function requestText(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  headers: Record<string, string>,
): Promise<{ text: string; url?: string }> {
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller === undefined
    ? undefined
    : setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      headers,
      ...(controller === undefined ? {} : { signal: controller.signal }),
    });
    if (response === null || typeof response !== 'object') throw new Error('GitHub 没有响应');
    if (!response.ok) {
      if (response.status === 404) throw new Error('仓库里还没有发布版本');
      if (response.status === 403) throw new Error('GitHub 访问受限，请稍后再试');
      throw new Error('GitHub 返回 HTTP ' + response.status);
    }
    let text = '';
    if (typeof response.text === 'function') text = await response.text();
    else if (typeof response.json === 'function') text = JSON.stringify(await response.json());
    return { text, ...(typeof response.url === 'string' && response.url.length > 0 ? { url: response.url } : {}) };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('检查更新超时');
    if (error instanceof Error) throw error;
    throw new Error(String(error));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 并行尝试多个地址，返回最先成功的结果；全部失败才抛错。 */
function anySuccess<T>(tasks: Promise<T>[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (tasks.length === 0) {
      reject(new Error('没有可用的更新地址'));
      return;
    }
    let pending = tasks.length;
    let lastError: unknown;
    for (const task of tasks) {
      task.then(resolve, (error) => {
        lastError = error;
        pending -= 1;
        if (pending === 0) reject(lastError instanceof Error ? lastError : new Error(String(lastError)));
      });
    }
  });
}

/** 通过镜像拿到 API 结果时，把 GitHub 链接也换成镜像链接（浏览器里同样能开）。 */
function proxyInfo(info: LatestReleaseInfo, mirror: string): LatestReleaseInfo {
  const proxy = (url: string): string =>
    /^https:\/\/github\.com\//i.test(url) ? mirror + url : url;
  return {
    ...info,
    ...(info.apk === undefined ? {} : { apk: { ...info.apk, url: proxy(info.apk.url) } }),
    releaseUrl: proxy(info.releaseUrl),
  };
}

/** 从 release 页面（或其 expanded_assets 片段）里找 APK 链接。 */
export function pickApkFromHtml(html: string, mirror?: string): AppUpdateAsset | undefined {
  const pattern = /href="([^"]*\/releases\/download\/[^"]*\/dsh-remote-(\d+\.\d+\.\d+)\.apk)"/g;
  let best: AppUpdateAsset | undefined;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const version = match[2]!;
    let url = match[1]!;
    if (!/^https?:\/\//i.test(url)) url = 'https://github.com' + (url.startsWith('/') ? '' : '/') + url;
    if (mirror !== undefined && /^https:\/\/github\.com\//i.test(url)) url = mirror + url;
    const candidate: AppUpdateAsset = { version, name: 'dsh-remote-' + version + '.apk', url };
    if (best === undefined || compareVersions(candidate.version, best.version) > 0) best = candidate;
  }
  return best;
}

function tagFromHtml(html: string, finalUrl?: string): string | undefined {
  const fromUrl = finalUrl === undefined ? null : /\/releases\/tag\/(v?\d+\.\d+\.\d+)/.exec(finalUrl);
  if (fromUrl !== null) return fromUrl[1];
  const fromHtml = /\/releases\/tag\/(v?\d+\.\d+\.\d+)/.exec(html);
  return fromHtml === null ? undefined : fromHtml[1];
}

/**
 * 向 GitHub 查询最新 Release。失败时抛出带中文说明的 Error。
 *
 * 国内环境：先并行试 GitHub API（直连 + 加速镜像）；API 都不通时再抓 Releases
 * 页面（直连 + 镜像）并解析 expanded_assets 里的 APK 链接。全部失败才报错。
 */
export async function fetchLatestRelease(
  currentVersion: unknown,
  options: FetchReleaseOptions = {},
): Promise<LatestReleaseInfo> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前环境无法访问网络');
  const timeoutMs = options.timeoutMs ?? 8_000;
  const mirrors = options.mirrors ?? APP_UPDATE_MIRROR_PREFIXES;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'dsh-remote-app/' + String(currentVersion ?? '0.0.0'),
  };
  const pageHeaders = { ...headers, Accept: 'text/html' };
  let lastError: unknown;

  // 1) JSON API：直连 + 镜像并行，谁先成功用谁。
  try {
    const apiUrls = [APP_UPDATE_API_URL, ...mirrors.map((mirror) => mirror + APP_UPDATE_API_URL)];
    return await anySuccess(apiUrls.map((url, index) => (async () => {
      const { text } = await requestText(url, fetchImpl, timeoutMs, headers);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('GitHub 返回的内容无法解析');
      }
      const info = readLatestRelease(parsed, currentVersion);
      if (info.latestVersion === undefined) throw new Error('Release 里没有版本号');
      return index === 0 ? info : proxyInfo(info, mirrors[index - 1]!);
    })()));
  } catch (error) {
    lastError = error;
  }

  // 2) Releases 页面：直连 + 镜像并行；再从 expanded_assets 里取 APK 链接。
  try {
    const pageUrls = [APP_UPDATE_RELEASE_PAGE, ...mirrors.map((mirror) => mirror + APP_UPDATE_RELEASE_PAGE)];
    return await anySuccess(pageUrls.map((url, index) => (async () => {
      const mirror = index === 0 ? undefined : mirrors[index - 1]!;
      const page = await requestText(url, fetchImpl, timeoutMs, pageHeaders);
      const tag = tagFromHtml(page.text, page.url);
      if (tag === undefined) throw new Error('发布页里没有版本号');
      const assetsUrl = 'https://github.com/' + APP_UPDATE_REPO + '/releases/expanded_assets/' + tag;
      const assetUrls = [assetsUrl, ...mirrors.map((prefix) => prefix + assetsUrl)];
      let assetsHtml = '';
      try {
        assetsHtml = await anySuccess(assetUrls.map((assetUrl) =>
          requestText(assetUrl, fetchImpl, timeoutMs, pageHeaders).then((result) => result.text)));
      } catch {
        // 没有附件片段也至少能给出新版本号。
      }
      const apk = pickApkFromHtml(assetsHtml, mirror);
      const latestVersion = apk?.version ?? tag.replace(/^v/, '');
      const releaseUrl = 'https://github.com/' + APP_UPDATE_REPO + '/releases/tag/' + tag;
      return {
        latestVersion,
        available: compareVersions(latestVersion, currentVersion) > 0,
        ...(apk === undefined ? {} : { apk }),
        releaseUrl: mirror === undefined ? releaseUrl : mirror + releaseUrl,
      } satisfies LatestReleaseInfo;
    })()));
  } catch (error) {
    lastError = error;
  }

  throw lastError instanceof Error ? lastError : new Error('检查更新失败');
}
