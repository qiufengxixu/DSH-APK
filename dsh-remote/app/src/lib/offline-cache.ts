/**
 * offline-cache.ts - a small, last-known snapshot of the host for the case where
 * the computer is off.
 *
 * Without it the app cannot get past the connect screen at all: `restore()`
 * needs GET /v1/health, and a sleeping PC answers nothing. Keeping the project
 * list around means the app can still open, show what was there last time, and
 * say "computer is not running" instead of dropping the user on a pairing form.
 *
 * Only what the list screen needs is stored (host identity + session rows), and
 * it never leaves the phone. Nothing here is secret: no token, no transcript.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { getActiveHostKey, hostScopedKey, sanitizeHostScope } from './host-scope';
import type { HostInfo, SessionRow, WorkspaceRow } from './types';

/** 旧版所有电脑共用一份：只用于一次性迁移。 */
const LEGACY_KEY = 'dshremote_offline_v1';
/** 每台电脑一份离线快照（用户 2026-12-22：切电脑不能拿错列表）。 */
const KEY_PREFIX = 'dshremote_offline_v2';

/** Cap the stored list so a huge account cannot balloon AsyncStorage. */
const MAX_ROWS = 80;

export interface OfflineSnapshot {
  savedAt: number;
  /**
   * 这份快照属于哪台电脑（hosts 注册表的 id）。
   *
   * 一个手机可以配多台电脑，快照只能拿给同一台用；更早的版本没存这个字段，
   * 读的时候当作「未标记」，仍可给当前这台兜底，下次刷新就会带上标记。
   */
  hostKey?: string;
  host?: HostInfo;
  sessions: SessionRow[];
  workspaces?: WorkspaceRow[];
}

/** Overwrites the snapshot after a successful refresh. Never throws. */
export async function saveOfflineSnapshot(
  input: {
    host?: HostInfo;
    sessions: SessionRow[];
    workspaces?: WorkspaceRow[];
  },
  hostKey?: string,
): Promise<void> {
  const scope = sanitizeHostScope(hostKey ?? getActiveHostKey());
  try {
    const payload: OfflineSnapshot = {
      savedAt: Date.now(),
      hostKey: scope,
      ...(input.host === undefined ? {} : { host: input.host }),
      sessions: input.sessions.slice(0, MAX_ROWS),
      ...(input.workspaces === undefined ? {} : { workspaces: input.workspaces }),
    };
    await AsyncStorage.setItem(hostScopedKey(KEY_PREFIX, scope), JSON.stringify(payload));
  } catch {
    // A failed cache write must never disturb a working connection.
  }
}

/** Reads the last snapshot; null when there is none or it is unusable. */
export async function loadOfflineSnapshot(hostKey?: string): Promise<OfflineSnapshot | null> {
  const scope = sanitizeHostScope(hostKey ?? getActiveHostKey());
  try {
    let raw = await AsyncStorage.getItem(hostScopedKey(KEY_PREFIX, scope));
    if (raw === null) {
      // 旧版单份快照：只有它没标电脑、或者标的正是这台时才能拿来用。
      const legacy = await AsyncStorage.getItem(LEGACY_KEY);
      if (legacy !== null) {
        let owner: string | undefined;
        try {
          const parsed = JSON.parse(legacy) as Partial<OfflineSnapshot> | null;
          owner = typeof parsed?.hostKey === 'string' ? sanitizeHostScope(parsed.hostKey) : undefined;
        } catch {
          owner = undefined;
        }
        if (owner === undefined || owner === scope) {
          raw = legacy;
          await AsyncStorage.setItem(hostScopedKey(KEY_PREFIX, scope), legacy);
          await AsyncStorage.removeItem(LEGACY_KEY);
        }
      }
    }
    if (raw === null || raw.length === 0) return null;
    const parsed = JSON.parse(raw) as Partial<OfflineSnapshot> | null;
    if (parsed === null || typeof parsed !== 'object') return null;
    if (typeof parsed.hostKey === 'string' && sanitizeHostScope(parsed.hostKey) !== scope) {
      return null;
    }
    const sessions = Array.isArray(parsed.sessions) ? parsed.sessions.filter((row) => row !== null && typeof row === 'object') : [];
    if (sessions.length === 0) return null;
    return {
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      ...(typeof parsed.hostKey === 'string' ? { hostKey: parsed.hostKey } : {}),
      ...(parsed.host === undefined ? {} : { host: parsed.host }),
      sessions,
      ...(parsed.workspaces === undefined ? {} : { workspaces: parsed.workspaces }),
    };
  } catch {
    return null;
  }
}

/** Forgets the snapshot (disconnect / re-pair to a different host). */
export async function clearOfflineSnapshot(hostKey?: string): Promise<void> {
  const scope = hostKey === undefined ? undefined : sanitizeHostScope(hostKey);
  try {
    if (scope !== undefined) {
      const raw = await AsyncStorage.getItem(hostScopedKey(KEY_PREFIX, scope));
      if (raw !== null && raw.length > 0) {
        const parsed = JSON.parse(raw) as Partial<OfflineSnapshot> | null;
        if (parsed !== null && typeof parsed === 'object' &&
            typeof parsed.hostKey === 'string' && sanitizeHostScope(parsed.hostKey) !== scope) {
          return;
        }
      }
      await AsyncStorage.removeItem(hostScopedKey(KEY_PREFIX, scope));
      // 旧版全局快照如果属于这台，也一起清掉。
      const legacy = await AsyncStorage.getItem(LEGACY_KEY);
      if (legacy !== null) {
        try {
          const parsed = JSON.parse(legacy) as Partial<OfflineSnapshot> | null;
          const owner = typeof parsed?.hostKey === 'string' ? sanitizeHostScope(parsed.hostKey) : undefined;
          if (owner === undefined || owner === scope) await AsyncStorage.removeItem(LEGACY_KEY);
        } catch {
          // 坏快照不影响断开。
        }
      }
      return;
    }
    await AsyncStorage.removeItem(LEGACY_KEY);
  } catch {
    // Ignore.
  }
}

/** 电脑 id 从 url 哈希升级成 hostId 时，把它的离线快照搬过去。 */
export async function migrateOfflineSnapshotHostScope(fromKey: string, toKey: string): Promise<void> {
  const from = sanitizeHostScope(fromKey);
  const to = sanitizeHostScope(toKey);
  if (from === to) return;
  try {
    const raw = await AsyncStorage.getItem(hostScopedKey(KEY_PREFIX, from));
    if (raw === null) return;
    const target = hostScopedKey(KEY_PREFIX, to);
    if ((await AsyncStorage.getItem(target)) === null) await AsyncStorage.setItem(target, raw);
    await AsyncStorage.removeItem(hostScopedKey(KEY_PREFIX, from));
  } catch {
    // 下次再搬。
  }
}
