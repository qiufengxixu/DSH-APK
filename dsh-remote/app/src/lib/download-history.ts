/**
 * download-history.ts - the 「已下载」 list kept on the phone.
 *
 * Pure record operations (append / cap / prune / remove / tolerant parsing) so
 * they can be unit tested with an injected "does this file still exist" check.
 * The AsyncStorage and filesystem side lives in downloads.ts.
 */

/** One saved file, newest first in the stored list. */
export interface DownloadRecord {
  id: string;
  /** File name shown in the list. */
  name: string;
  /** Absolute URI of the saved file (app directory or SAF document). */
  path: string;
  /** Bytes, when the host/file could report it. */
  size?: number;
  /** Save time (ms since epoch). */
  at: number;
  /** Where it went: the picked folder, or the app directory + share sheet. */
  target: 'folder' | 'share';
}

/** The list keeps at most this many entries. */
export const DOWNLOAD_HISTORY_LIMIT = 100;

function record(value: unknown): DownloadRecord | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const path = typeof row.path === 'string' ? row.path.trim() : '';
  if (!path) return undefined;
  const fallbackName = path.split(/[\\/]/).filter(Boolean).pop() ?? '';
  const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : fallbackName;
  if (!name) return undefined;
  const at = typeof row.at === 'number' && Number.isFinite(row.at) && row.at > 0 ? row.at : 0;
  const id = typeof row.id === 'string' && row.id ? row.id : path + ':' + at;
  const size = typeof row.size === 'number' && Number.isFinite(row.size) && row.size >= 0 ? row.size : undefined;
  return {
    id,
    name,
    path,
    ...(size === undefined ? {} : { size }),
    at,
    target: row.target === 'folder' ? 'folder' : 'share',
  };
}

/** Tolerant parse of the persisted JSON (a string or an already-parsed value). */
export function readDownloadRecords(raw: unknown): DownloadRecord[] {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const records: DownloadRecord[] = [];
  for (const entry of parsed) {
    const next = record(entry);
    if (next) records.push(next);
  }
  return records;
}

/** Newest first, one entry per id, capped to `limit`. */
export function appendDownloadRecord(
  list: readonly DownloadRecord[],
  next: DownloadRecord,
  limit = DOWNLOAD_HISTORY_LIMIT,
): DownloadRecord[] {
  const cap = Math.max(1, Math.floor(limit));
  return [next, ...list.filter((entry) => entry.id !== next.id)].slice(0, cap);
}

/** Drops entries whose file is gone (or cannot be checked). */
export function pruneDownloadRecords(
  list: readonly DownloadRecord[],
  exists: (path: string) => boolean,
): DownloadRecord[] {
  return list.filter((entry) => {
    try {
      return exists(entry.path);
    } catch {
      return false;
    }
  });
}

/** Drops one entry by id. */
export function removeDownloadRecord(list: readonly DownloadRecord[], id: string): DownloadRecord[] {
  return list.filter((entry) => entry.id !== id);
}

/* ------------------------------------------------------------- matching */

/**
 * Normalised form of a download key: decoded, one separator style, lower case
 * and without a trailing slash. `file://` is dropped so the persisted URI and a
 * plain path compare equal, and `%3A`-style escapes (SAF tree ids) decode the
 * same way on both sides.
 */
export function downloadMatchKey(value: string | null | undefined): string {
  let text = (value ?? '').trim().replace(/^<|>$/g, '').replace(/^["']|["']$/g, '');
  if (!text) return '';
  if (/^file:\/\//i.test(text)) text = text.slice('file://'.length);
  try {
    text = decodeURIComponent(text);
  } catch {
    // A stray "%" is kept as typed instead of dropping the key.
  }
  return text.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** Last segment of an already normalised key ('' for a bare root). */
function matchTail(key: string): string {
  return key.split('/').filter(Boolean).pop() ?? '';
}

/**
 * The record that already covers `key`, or undefined. A card only knows the
 * host path (or the file name of an attachment), never the place the phone
 * saved it to, so the comparison is deliberately tolerant: the key matches a
 * record's own path/name, the same path written with other separators
 * (`\` vs `/`, `file://`, percent escapes, case) or a trailing file name
 * (the saved copy always lands in a download folder).
 */
export function findDownloadRecord(
  list: readonly DownloadRecord[] | null | undefined,
  key: string | null | undefined,
): DownloadRecord | undefined {
  const wanted = downloadMatchKey(key);
  if (!wanted) return undefined;
  const wantedTail = matchTail(wanted);
  for (const entry of list ?? []) {
    const path = downloadMatchKey(entry.path);
    const name = downloadMatchKey(entry.name);
    if (path === wanted || name === wanted) return entry;
    if (wantedTail && (matchTail(path) === wantedTail || name === wantedTail)) return entry;
    if (path.endsWith('/' + wanted)) return entry;
  }
  return undefined;
}

/** 「1.2 MB」 / 「820 KB」 / 「640 B」; empty when the size is unknown. */
export function formatFileSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' B';
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = Math.round(value * 10) / 10;
  return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)) + ' ' + units[unit];
}
