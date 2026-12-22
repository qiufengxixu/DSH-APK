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
}

/** 向 GitHub 查询最新 Release。失败时抛出带中文说明的 Error。 */
export async function fetchLatestRelease(
  currentVersion: unknown,
  options: FetchReleaseOptions = {},
): Promise<LatestReleaseInfo> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前环境无法访问网络');
  const timeoutMs = options.timeoutMs ?? 12_000;
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller === undefined
    ? undefined
    : setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(APP_UPDATE_API_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'dsh-remote-app/' + String(currentVersion ?? '0.0.0'),
      },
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('GitHub 返回的内容无法解析');
    }
    return readLatestRelease(parsed, currentVersion);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('检查更新超时');
    if (error instanceof Error) throw error;
    throw new Error(String(error));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
