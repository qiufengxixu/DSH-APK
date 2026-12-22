/**
 * app-update.ts - App 自己的更新检测状态（用户 2026-12-22 要求）。
 *
 * 只负责：查 GitHub 最新 Release、记住上次检查/被忽略的版本、把状态暴露给界面。
 * 打开下载链接在界面里做（Linking.openURL），这里不碰 React Native。
 *
 * 自动提示的规则：
 * - 每 6 小时最多自动查一次（App 启动 / 回到前台时触发；手动检查不受限制）；
 * - 发现比当前 App 版本新的 Release 就提示；
 * - 用户点「暂不更新」后，这个版本不再自动弹（设置里仍然能看到并可更新）；
 * - 出了更新的版本会重新提示。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  APP_UPDATE_CHECK_INTERVAL_MS,
  APP_UPDATE_RELEASE_PAGE,
  compareVersions,
  fetchLatestRelease,
  type AppUpdateAsset,
  type FetchReleaseOptions,
} from './app-update-core';

const STORAGE_KEY = 'dshremote_app_update_v1';

export type AppUpdateStatus = 'idle' | 'checking' | 'done' | 'error';

export interface AppUpdateState {
  /** 当前 App 版本（由调用方从 appVersion() 传入）。 */
  currentVersion: string;
  status: AppUpdateStatus;
  latestVersion?: string;
  available: boolean;
  /** 最新 Release 里的 APK 直链；没有 APK 资产时只有 releaseUrl。 */
  apk?: AppUpdateAsset;
  releaseUrl: string;
  releaseName?: string;
  notes?: string;
  publishedAt?: string;
  /** 上次成功检查的时间（ms）。 */
  checkedAt?: number;
  /** 上次尝试检查的时间（ms，失败也记，用来限流）。 */
  attemptedAt?: number;
  /** 检查失败的说明。 */
  error?: string;
  /** 用户选择「暂不更新」的版本。 */
  dismissedVersion?: string;
  /** 本次运行已经自动提示过的版本（不持久化，避免反复弹窗）。 */
  promptedVersion?: string;
}

type Listener = () => void;
const listeners = new Set<Listener>();

let state: AppUpdateState = {
  currentVersion: '0.0.0',
  status: 'idle',
  available: false,
  releaseUrl: APP_UPDATE_RELEASE_PAGE,
};
let inflight: Promise<AppUpdateState> | null = null;
let hydratedVersion: string | undefined;

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 订阅者自己的错误不影响更新检查。
    }
  }
}

export function getAppUpdateState(): AppUpdateState {
  return state;
}

export function subscribeAppUpdate(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, max = 600): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function parseAsset(value: unknown): AppUpdateAsset | undefined {
  if (!isRecord(value)) return undefined;
  const url = text(value.url, 500);
  const name = text(value.name, 200);
  const version = text(value.version, 40);
  if (url === undefined || name === undefined || version === undefined) return undefined;
  return {
    url,
    name,
    version,
    ...(number(value.size) === undefined ? {} : { size: number(value.size) }),
  };
}

function parsePersisted(raw: string | null): Partial<AppUpdateState> {
  if (raw === null || raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const apk = parseAsset(parsed.apk);
  const checkedAt = number(parsed.checkedAt);
  const attemptedAt = number(parsed.attemptedAt);
  return {
    ...(text(parsed.latestVersion, 40) === undefined ? {} : { latestVersion: text(parsed.latestVersion, 40) }),
    ...(apk === undefined ? {} : { apk }),
    ...(text(parsed.releaseUrl, 500) === undefined ? {} : { releaseUrl: text(parsed.releaseUrl, 500) }),
    ...(text(parsed.releaseName, 120) === undefined ? {} : { releaseName: text(parsed.releaseName, 120) }),
    ...(text(parsed.notes, 400) === undefined ? {} : { notes: text(parsed.notes, 400) }),
    ...(text(parsed.publishedAt, 40) === undefined ? {} : { publishedAt: text(parsed.publishedAt, 40) }),
    ...(checkedAt === undefined ? {} : { checkedAt }),
    ...(attemptedAt === undefined ? {} : { attemptedAt }),
    ...(text(parsed.dismissedVersion, 40) === undefined ? {} : { dismissedVersion: text(parsed.dismissedVersion, 40) }),
  };
}

async function persist(): Promise<void> {
  try {
    await AsyncStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...(state.latestVersion === undefined ? {} : { latestVersion: state.latestVersion }),
        ...(state.apk === undefined ? {} : { apk: state.apk }),
        releaseUrl: state.releaseUrl,
        ...(state.releaseName === undefined ? {} : { releaseName: state.releaseName }),
        ...(state.notes === undefined ? {} : { notes: state.notes }),
        ...(state.publishedAt === undefined ? {} : { publishedAt: state.publishedAt }),
        ...(state.checkedAt === undefined ? {} : { checkedAt: state.checkedAt }),
        ...(state.attemptedAt === undefined ? {} : { attemptedAt: state.attemptedAt }),
        ...(state.dismissedVersion === undefined ? {} : { dismissedVersion: state.dismissedVersion }),
      }),
    );
  } catch {
    // 写不进去只影响下次启动的记忆，不影响这次提示。
  }
}

function applyAvailability(next: AppUpdateState): AppUpdateState {
  const available = next.latestVersion !== undefined &&
    compareVersions(next.latestVersion, next.currentVersion) > 0;
  return { ...next, available };
}

/** 读回上次检查结果（幂等；同一版本只读一次）。 */
export async function hydrateAppUpdate(currentVersion: string): Promise<AppUpdateState> {
  if (hydratedVersion === currentVersion) return state;
  hydratedVersion = currentVersion;
  let raw: string | null = null;
  try {
    raw = await AsyncStorage.getItem(STORAGE_KEY);
  } catch {
    raw = null;
  }
  const persisted = parsePersisted(raw);
  state = applyAvailability({
    ...state,
    ...persisted,
    currentVersion,
    status: persisted.checkedAt === undefined ? 'idle' : 'done',
    error: undefined,
    promptedVersion: undefined,
  });
  emit();
  return state;
}

/** 查询 GitHub 最新 Release（手动检查用；同一时间只跑一个请求）。 */
export function checkAppUpdate(
  currentVersion: string,
  options: FetchReleaseOptions = {},
): Promise<AppUpdateState> {
  if (inflight !== null) return inflight;
  state = { ...state, currentVersion, status: 'checking', error: undefined };
  emit();
  inflight = (async () => {
    try {
      const info = await fetchLatestRelease(currentVersion, options);
      const attemptedAt = Date.now();
      state = applyAvailability({
        ...state,
        currentVersion,
        status: 'done',
        latestVersion: info.latestVersion,
        apk: info.apk,
        releaseUrl: info.releaseUrl,
        releaseName: info.releaseName,
        notes: info.notes,
        publishedAt: info.publishedAt,
        checkedAt: attemptedAt,
        attemptedAt,
        error: undefined,
      });
      await persist();
    } catch (error) {
      state = {
        ...state,
        currentVersion,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        attemptedAt: Date.now(),
      };
      await persist();
    } finally {
      inflight = null;
    }
    emit();
    return state;
  })();
  return inflight;
}

export interface MaybeCheckOptions extends FetchReleaseOptions {
  /** 自动检查的最小间隔（默认 6 小时）。 */
  intervalMs?: number;
  now?: () => number;
}

/**
 * 自动检查（App 启动 / 回前台 / 打开设置时调用）。
 * 距上次尝试不足 intervalMs 就直接返回；手动检查请用 checkAppUpdate。
 */
export async function maybeCheckAppUpdate(
  currentVersion: string,
  options: MaybeCheckOptions = {},
): Promise<AppUpdateState> {
  await hydrateAppUpdate(currentVersion);
  if (state.status === 'checking') return state;
  const interval = options.intervalMs ?? APP_UPDATE_CHECK_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const last = state.attemptedAt ?? state.checkedAt ?? 0;
  if (interval > 0 && now() - last < interval) return state;
  return checkAppUpdate(currentVersion, options);
}

/** 用户选择「暂不更新」：当前最新版本不再自动弹提示（设置里仍可更新）。 */
export function dismissAppUpdate(): void {
  if (state.latestVersion === undefined) return;
  state = { ...state, dismissedVersion: state.latestVersion };
  emit();
  void persist();
}

/** 记录本次运行已经自动提示过的版本（只影响内存，不持久化）。 */
export function markAppUpdatePrompted(version: string | undefined): void {
  if (version === undefined || state.promptedVersion === version) return;
  state = { ...state, promptedVersion: version };
  emit();
}

/** 点击「去更新」时要打开的地址：优先 APK 直链，其次 Release 页面。 */
export function appUpdateUrl(value: AppUpdateState = state): string {
  return value.apk?.url ?? value.releaseUrl;
}

/** 测试用：清空模块状态。 */
export function resetAppUpdateForTests(): void {
  state = {
    currentVersion: '0.0.0',
    status: 'idle',
    available: false,
    releaseUrl: APP_UPDATE_RELEASE_PAGE,
  };
  inflight = null;
  hydratedVersion = undefined;
  listeners.clear();
}
