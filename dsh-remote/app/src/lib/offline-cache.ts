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

import type { HostInfo, SessionRow, WorkspaceRow } from './types';

const KEY = 'dshremote_offline_v1';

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
  try {
    const payload: OfflineSnapshot = {
      savedAt: Date.now(),
      ...(hostKey === undefined ? {} : { hostKey }),
      ...(input.host === undefined ? {} : { host: input.host }),
      sessions: input.sessions.slice(0, MAX_ROWS),
      ...(input.workspaces === undefined ? {} : { workspaces: input.workspaces }),
    };
    await AsyncStorage.setItem(KEY, JSON.stringify(payload));
  } catch {
    // A failed cache write must never disturb a working connection.
  }
}

/** Reads the last snapshot; null when there is none or it is unusable. */
export async function loadOfflineSnapshot(hostKey?: string): Promise<OfflineSnapshot | null> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (raw === null || raw.length === 0) return null;
    const parsed = JSON.parse(raw) as Partial<OfflineSnapshot> | null;
    if (parsed === null || typeof parsed !== 'object') return null;
    if (hostKey !== undefined && typeof parsed.hostKey === 'string' && parsed.hostKey !== hostKey) {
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
  try {
    if (hostKey !== undefined) {
      const raw = await AsyncStorage.getItem(KEY);
      if (raw !== null && raw.length > 0) {
        const parsed = JSON.parse(raw) as Partial<OfflineSnapshot> | null;
        // 别的电脑的快照不能因为断开这一台就被删掉。
        if (parsed !== null && typeof parsed === 'object' &&
            typeof parsed.hostKey === 'string' && parsed.hostKey !== hostKey) {
          return;
        }
      }
    }
    await AsyncStorage.removeItem(KEY);
  } catch {
    // Ignore.
  }
}
