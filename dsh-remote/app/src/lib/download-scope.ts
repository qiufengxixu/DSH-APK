/**
 * download-scope.ts - 下载历史的按电脑分区（只有 key 和迁移，不碰文件系统）。
 *
 * 单独拆出来是为了 store 在切电脑 / 升级电脑 id 时能调用迁移，而不用把
 * expo-file-system / expo-sharing 那一整套带进 store 的测试加载器。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { hostScopedKey, sanitizeHostScope } from './host-scope';

/** 旧版所有电脑共用一份下载历史：只用于一次性迁移。 */
export const LEGACY_DOWNLOAD_HISTORY_KEY = 'dshremote_downloads_v1';
/** 每台电脑一份「已下载」列表（用户 2026-12-22）。 */
export const DOWNLOAD_HISTORY_KEY_PREFIX = 'dshremote_downloads_v2';

/** 旧版所有电脑共用一份下载位置设置：只用于一次性迁移。 */
export const LEGACY_DOWNLOAD_SETTINGS_KEY = 'dshremote_download_v1';
/** 每台电脑一份下载位置设置（用户 2026-12-23：每个设备绑定各自的下载设置）。 */
export const DOWNLOAD_SETTINGS_KEY_PREFIX = 'dshremote_download_v2';

/** 旧的全局下载历史归给升级前的那台电脑（一次性）。 */
export async function migrateLegacyDownloadHistory(legacyHostKey: string): Promise<void> {
  const scope = sanitizeHostScope(legacyHostKey);
  try {
    const legacy = await AsyncStorage.getItem(LEGACY_DOWNLOAD_HISTORY_KEY);
    if (legacy === null) return;
    const target = hostScopedKey(DOWNLOAD_HISTORY_KEY_PREFIX, scope);
    if ((await AsyncStorage.getItem(target)) === null) await AsyncStorage.setItem(target, legacy);
    await AsyncStorage.removeItem(LEGACY_DOWNLOAD_HISTORY_KEY);
  } catch {
    // 下次启动再试。
  }
}

/** 电脑 id 从 url 哈希升级成 hostId 时，把下载历史一起搬过去。 */
export async function migrateDownloadHistoryHostScope(fromKey: string, toKey: string): Promise<void> {
  const from = sanitizeHostScope(fromKey);
  const to = sanitizeHostScope(toKey);
  if (from === to) return;
  try {
    const raw = await AsyncStorage.getItem(hostScopedKey(DOWNLOAD_HISTORY_KEY_PREFIX, from));
    if (raw === null) return;
    const target = hostScopedKey(DOWNLOAD_HISTORY_KEY_PREFIX, to);
    if ((await AsyncStorage.getItem(target)) === null) await AsyncStorage.setItem(target, raw);
    await AsyncStorage.removeItem(hostScopedKey(DOWNLOAD_HISTORY_KEY_PREFIX, from));
  } catch {
    // 下次再搬。
  }
}

/** 旧的全局下载位置归给升级前的那台电脑（一次性）。 */
export async function migrateLegacyDownloadSettings(legacyHostKey: string): Promise<void> {
  const scope = sanitizeHostScope(legacyHostKey);
  try {
    const legacy = await AsyncStorage.getItem(LEGACY_DOWNLOAD_SETTINGS_KEY);
    if (legacy === null) return;
    const target = hostScopedKey(DOWNLOAD_SETTINGS_KEY_PREFIX, scope);
    if ((await AsyncStorage.getItem(target)) === null) await AsyncStorage.setItem(target, legacy);
    await AsyncStorage.removeItem(LEGACY_DOWNLOAD_SETTINGS_KEY);
  } catch {
    // 下次启动再试。
  }
}

/** 电脑 id 从 url 哈希升级成 hostId 时，把下载位置设置一起搬过去。 */
export async function migrateDownloadSettingsHostScope(fromKey: string, toKey: string): Promise<void> {
  const from = sanitizeHostScope(fromKey);
  const to = sanitizeHostScope(toKey);
  if (from === to) return;
  try {
    const raw = await AsyncStorage.getItem(hostScopedKey(DOWNLOAD_SETTINGS_KEY_PREFIX, from));
    if (raw === null) return;
    const target = hostScopedKey(DOWNLOAD_SETTINGS_KEY_PREFIX, to);
    if ((await AsyncStorage.getItem(target)) === null) await AsyncStorage.setItem(target, raw);
    await AsyncStorage.removeItem(hostScopedKey(DOWNLOAD_SETTINGS_KEY_PREFIX, from));
  } catch {
    // 下次再搬。
  }
}
