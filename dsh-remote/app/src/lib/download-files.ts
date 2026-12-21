/**
 * download-files.ts - pure naming and target rules for saving host files.
 *
 * Free of expo / react-native imports so node --test can load it directly
 * (downloads.ts holds the IO). Everything here is deterministic: no clock, no
 * filesystem, no store.
 */

/** Where a save goes: a user-picked folder, or the app directory + share sheet. */
export type DownloadLocation = 'directory' | 'share';

/** A folder the user picked with the system picker (Android SAF tree). */
export interface DownloadDirectory {
  /** Tree URI the picker returned (content://… on Android). */
  uri: string;
  /** Folder name shown in settings, e.g. 「下载」. */
  name: string;
}

export interface DownloadSettings {
  directory?: DownloadDirectory;
}

/** Sub-folder of the app's document directory used when no folder is picked. */
export const DOWNLOAD_FOLDER = 'downloads';

/** Shown when a link carries no usable filename. */
export const FALLBACK_FILENAME = '下载文件';

export const FALLBACK_DIRECTORY_NAME = '已选文件夹';

/** Longest filename we write (extensions are kept). */
const MAX_FILENAME = 96;

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function limitFilename(name: string): string {
  if (name.length <= MAX_FILENAME) return name;
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
  const stem = extension ? name.slice(0, dot) : name;
  return stem.slice(0, Math.max(1, MAX_FILENAME - extension.length)) + extension;
}

/**
 * Turns any label, path or URL tail into a single safe filename: only the last
 * path segment survives, separators and reserved characters become `_`, and a
 * name that would be empty (or `.`/`..`) falls back instead.
 */
export function sanitizeFilename(name: string | null | undefined, fallback = FALLBACK_FILENAME): string {
  const base = (name ?? '').trim().split(/[\\/]/).filter(Boolean).pop() ?? '';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  return cleaned ? limitFilename(cleaned) : fallback;
}

/** The filename a URL points at, or the fallback when the URL has none. */
export function filenameFromUrl(url: string | null | undefined, fallback = FALLBACK_FILENAME): string {
  const value = (url ?? '').trim();
  if (!value) return fallback;
  const withoutQuery = value.split(/[?#]/)[0] ?? '';
  // Drop "scheme://host" so a bare origin never becomes the filename.
  const path = /^[a-z][a-z\d+.-]*:\/\//i.test(withoutQuery)
    ? withoutQuery.replace(/^[a-z][a-z\d+.-]*:\/\/[^/]*/i, '')
    : withoutQuery;
  const tail = path.split(/[\\/]/).filter(Boolean).pop() ?? '';
  return sanitizeFilename(decode(tail), fallback);
}

/** The last path segment of a URI (file:// or content://), decoded. */
export function fileNameFromUri(uri: string | null | undefined): string {
  const value = (uri ?? '').trim();
  if (!value) return '';
  const tail = value.split(/[\\/]/).filter(Boolean).pop() ?? '';
  return decode(tail).split(/[\\/]/).filter(Boolean).pop() ?? '';
}

/** Appends （1）, （2）… before the extension until the name is free. */
export function uniqueFilename(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  let index = 1;
  while (used.has(stem + '（' + index + '）' + extension)) index += 1;
  return stem + '（' + index + '）' + extension;
}

/**
 * Where a save should go. Android may keep the picked SAF folder across
 * launches; every other platform (and Android without a folder) falls back to
 * the app directory plus the share sheet, because iOS folder access only lasts
 * for the session that picked it.
 */
export function downloadTarget(settings: DownloadSettings | null | undefined, platform: string): DownloadLocation {
  if (platform !== 'android') return 'share';
  return settings?.directory?.uri ? 'directory' : 'share';
}

/** Best-effort folder name for a persisted SAF tree URI. */
export function directoryNameFromUri(uri: string | null | undefined): string {
  const value = (uri ?? '').trim();
  if (!value) return FALLBACK_DIRECTORY_NAME;
  const decoded = decode(value);
  const segment = decoded.split(/[\\/]/).filter(Boolean).pop() ?? '';
  // SAF tree ids look like "primary:Download/sub" — keep the last real segment.
  const name = segment.split(':').filter(Boolean).pop() ?? '';
  return sanitizeFilename(name, FALLBACK_DIRECTORY_NAME);
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  html: 'text/html',
  xml: 'application/xml',
  yml: 'text/yaml',
  yaml: 'text/yaml',
  zip: 'application/zip',
  gz: 'application/gzip',
  apk: 'application/vnd.android.package-archive',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** MIME type from the file extension, so SAF files open in the right app. */
export function mimeForFilename(name: string | null | undefined): string {
  const match = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec((name ?? '').trim());
  return (match?.[1] && MIME[match[1].toLowerCase()]) || 'application/octet-stream';
}

/* ------------------------------------------------------------- progress */

/** Clamp any progress value to 0–1; NaN and infinities become 0. */
export function clampProgress(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  return Math.min(1, Math.max(0, fraction));
}

/** 「0%」 / 「50%」 / 「100%」 for a 0–1 fraction (clamped). */
export function formatProgress(fraction: number): string {
  return Math.round(clampProgress(fraction) * 100) + '%';
}

/** 「820 KB」 / 「1.2 MB」 — a size, not a rate. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

/** 「820 KB/s」 / 「1.2 MB/s」 for a byte-per-second rate. */
export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 KB/s';
  return formatBytes(bytesPerSecond) + '/s';
}

/**
 * 0–1 from the downloader's byte counters. A total of `-1` means the server
 * sent no Content-Length, so the fraction stays at 0 until the file is done.
 */
export function progressFraction(bytesWritten: number, totalBytes: number): number {
  if (!Number.isFinite(bytesWritten) || !Number.isFinite(totalBytes)) return 0;
  if (bytesWritten <= 0 || totalBytes <= 0) return 0;
  return clampProgress(bytesWritten / totalBytes);
}
