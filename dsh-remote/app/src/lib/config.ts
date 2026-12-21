/**
 * Persistence for the pairing state.
 *
 * Protocol section 6.1: the device token lives in expo-secure-store, while the
 * non-secret connection metadata (baseUrl, device name/id, host identity) lives
 * in AsyncStorage.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { randomUuid } from './ids';
import { sanitizeHostKey } from './hosts';
import { uniqueOrigins } from './origin-race';
import { normalizeClientTimeZone } from './timezone';
import type { StoredConnectionMeta } from './types';

const TOKEN_KEY = 'dshremote_token';
const META_KEY = 'dshremote_connection_v1';
const DEVICE_KEY = 'dshremote_device_v1';
const WEB_TOKEN_KEY = 'dshremote_token_web';

function isWeb(): boolean {
  return Platform.OS === 'web';
}

/** Read the persisted device token (protocol 1.3). */
export async function loadToken(): Promise<string | null> {
  try {
    if (isWeb()) return await AsyncStorage.getItem(WEB_TOKEN_KEY);
    return await SecureStore.getItemAsync(TOKEN_KEY);
  } catch {
    return null;
  }
}

/** Persist the device token after a successful pairing. */
export async function saveToken(token: string): Promise<void> {
  try {
    if (isWeb()) {
      await AsyncStorage.setItem(WEB_TOKEN_KEY, token);
      return;
    }
    await SecureStore.setItemAsync(TOKEN_KEY, token);
  } catch {
    // A failed secure write must not crash pairing; the next restore just asks
    // the user to pair again.
  }
}

/** Forget the device token (disconnect / re-pair). */
export async function clearToken(): Promise<void> {
  try {
    if (isWeb()) await AsyncStorage.removeItem(WEB_TOKEN_KEY);
    else await SecureStore.deleteItemAsync(TOKEN_KEY);
  } catch {
    // Ignore: nothing to delete.
  }
}

/** SecureStore / AsyncStorage key for one host's device token. */
export function hostTokenStorageKey(hostId: string): string {
  return 'dshremote_token_' + sanitizeHostKey(hostId);
}

/** Read the device token of one host (multi-host registry). */
export async function loadHostToken(hostId: string): Promise<string | null> {
  try {
    const key = hostTokenStorageKey(hostId);
    if (isWeb()) return await AsyncStorage.getItem(key + '_web');
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

/** Persist one host's device token. */
export async function saveHostToken(hostId: string, token: string): Promise<void> {
  try {
    const key = hostTokenStorageKey(hostId);
    if (isWeb()) {
      await AsyncStorage.setItem(key + '_web', token);
      return;
    }
    await SecureStore.setItemAsync(key, token);
  } catch {
    // 与 saveToken 一样：写失败不打断配对。
  }
}

/** Forget one host's device token. */
export async function clearHostToken(hostId: string): Promise<void> {
  try {
    const key = hostTokenStorageKey(hostId);
    if (isWeb()) await AsyncStorage.removeItem(key + '_web');
    else await SecureStore.deleteItemAsync(key);
  } catch {
    // 没有可删的就算了。
  }
}

/** Read persisted connection metadata. */
export async function loadConnectionMeta(): Promise<StoredConnectionMeta | null> {
  try {
    const raw = await AsyncStorage.getItem(META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredConnectionMeta> | null;
    if (!parsed || typeof parsed.baseUrl !== 'string' || parsed.baseUrl === '') return null;
    // The alternate origin is only useful when it is a different address.
    const altBaseUrl = typeof parsed.altBaseUrl === 'string' ? parsed.altBaseUrl.trim() : '';
    // Every address this host was reachable at last time: the older builds only
    // stored two, so fold those in and keep the list deduplicated.
    const stored = Array.isArray(parsed.origins) ? parsed.origins.filter((item) => typeof item === 'string') : [];
    const origins = uniqueOrigins([...stored, parsed.baseUrl, altBaseUrl]);
    return {
      baseUrl: parsed.baseUrl,
      ...(altBaseUrl && altBaseUrl !== parsed.baseUrl ? { altBaseUrl } : {}),
      ...(origins.length > 1 ? { origins } : {}),
      deviceId: typeof parsed.deviceId === 'string' && parsed.deviceId ? parsed.deviceId : randomUuid(),
      deviceName:
        typeof parsed.deviceName === 'string' && parsed.deviceName ? parsed.deviceName : defaultDeviceName(),
      hostId: typeof parsed.hostId === 'string' ? parsed.hostId : undefined,
      hostName: typeof parsed.hostName === 'string' ? parsed.hostName : undefined,
    };
  } catch {
    return null;
  }
}

/** Persist connection metadata. */
export async function saveConnectionMeta(meta: StoredConnectionMeta): Promise<void> {
  try {
    await AsyncStorage.setItem(META_KEY, JSON.stringify(meta));
  } catch {
    // Non-fatal: pairing still works for this launch.
  }
}

/** Forget connection metadata. */
export async function clearConnectionMeta(): Promise<void> {
  try {
    await AsyncStorage.removeItem(META_KEY);
  } catch {
    // Ignore.
  }
}

/**
 * The app's own device id, stored outside the connection metadata.
 *
 * Re-pairing clears the address list, and minting a fresh id there made the host
 * grow one "device" per connection method — deleting one of them in Settings
 * looked like deleting a route. The id belongs to the install, not the pairing.
 */
export async function loadDeviceId(): Promise<string | null> {
  try {
    const id = await AsyncStorage.getItem(DEVICE_KEY);
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/** Remembers the device id so every later pairing re-keys the same host record. */
export async function saveDeviceId(deviceId: string | undefined | null): Promise<void> {
  if (typeof deviceId !== 'string' || deviceId.length === 0) return;
  try {
    await AsyncStorage.setItem(DEVICE_KEY, deviceId);
  } catch {
    // Non-fatal: the host would just see one extra device next launch.
  }
}

/** Friendly default device name shown to the host. */
export function defaultDeviceName(): string {
  if (Platform.OS === 'ios') return 'iPhone';
  if (Platform.OS === 'android') return 'Android 手机';
  return 'DSH Remote 应用';
}

/**
 * Stable per-install device id, created lazily. The host may replace it with
 * the id it returns from /v1/pair; config keeps whichever the host accepted.
 */
export async function loadOrCreateDeviceId(): Promise<string> {
  const meta = await loadConnectionMeta();
  return meta?.deviceId ?? randomUuid();
}

/** Platform string reported to the host during pairing ("android" | "ios" | "web"). */
export function platformName(): string {
  return Platform.OS;
}

/** app version reported to the host during pairing. */
export function appVersion(): string {
  const version = Constants.expoConfig?.version;
  return typeof version === 'string' && version ? version : '0.1.0';
}

/**
 * Best-effort IANA timezone sent with prompts (protocol 3.8).
 *
 * DSH only accepts "UTC" or Area/Location names; devices that report "GMT" (or
 * anything else unusual) would otherwise make every prompt fail with a host
 * internal error, so the value is normalised and dropped when untrusted.
 */
export function getClientTimeZone(): string | undefined {
  try {
    return normalizeClientTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return undefined;
  }
}
