/**
 * downloads.ts - saving host files onto the phone.
 *
 * Two targets, via the Expo SDK 58 `expo-file-system` classes:
 * - a folder the user picked with `Directory.pickDirectoryAsync()` (on Android
 *   the tree URI is a `content://` SAF document, so files are created with
 *   `directory.createFile(name, mime)` and filled with `file.write(base64,
 *   { encoding: 'base64' })`);
 * - otherwise the app's document directory (`Paths.document`), then the system
 *   share sheet (`expo-sharing`) so the user can put the file anywhere.
 *
 * Naming and target rules are pure and live in download-files.ts (unit tested).
 * See https://docs.expo.dev/versions/v58.0.0/sdk/filesystem/ and
 * https://docs.expo.dev/versions/v58.0.0/sdk/sharing/.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';

import { resumePlan, sizeVerdict } from './download-resume';
import { probeFileSize } from './file-size';
import { getActiveHostKey, hostScopedKey, sanitizeHostScope } from './host-scope';
import {
  DOWNLOAD_HISTORY_KEY_PREFIX,
  DOWNLOAD_SETTINGS_KEY_PREFIX,
  LEGACY_DOWNLOAD_HISTORY_KEY,
  LEGACY_DOWNLOAD_SETTINGS_KEY,
} from './download-scope';
import {
  getKnownHostOrigins,
  getSecureChannel,
  isHostV1Url,
  splitHostUrl,
  type SecureChannel,
} from './secure-session';

import {
  DOWNLOAD_FOLDER,
  directoryNameFromUri,
  downloadTarget,
  filenameFromUrl,
  mimeForFilename,
  progressFraction,
  sanitizeFilename,
  uniqueFilename,
  type DownloadDirectory,
  type DownloadLocation,
  type DownloadSettings,
} from './download-files';
import {
  DOWNLOAD_HISTORY_LIMIT,
  appendDownloadRecord,
  pruneDownloadRecords,
  readDownloadRecords,
  removeDownloadRecord,
  type DownloadRecord,
} from './download-history';
import { randomUuid } from './ids';

export * from './download-files';
export * from './download-history';

/** 每台电脑一份下载位置（用户 2026-12-23：设置 / 下载信息按设备绑定）。 */
function downloadSettingsKey(hostKey?: string): string {
  return hostScopedKey(DOWNLOAD_SETTINGS_KEY_PREFIX, hostKey ?? getActiveHostKey());
}
/**
 * Files up to this size are copied into a picked folder as one base64 string.
 * Above it the encode would cost several times the file size in JS memory — the
 * 142 MB APK build died with `OutOfMemoryError` on `FileSystemFile.base64`.
 */
const SAF_BASE64_LIMIT = 16 * 1024 * 1024;
/** Chunk size for the handle copy: big enough to be fast, small enough to be safe. */
const COPY_CHUNK_BYTES = 2 * 1024 * 1024;

export type DownloadErrorCode = 'cancelled' | 'unsupported' | 'permission' | 'network' | 'write';

/** A save that failed for a reason the UI can explain. */
export class DownloadError extends Error {
  readonly code: DownloadErrorCode;

  constructor(code: DownloadErrorCode, message: string) {
    super(message);
    this.name = 'DownloadError';
    this.code = code;
  }
}

export interface SaveDownloadInput {
  /** Absolute URL of the file (host file endpoint, attachment or http link). */
  url: string;
  /** Name the file should get; derived from the URL when omitted. */
  filename?: string;
  /** MIME type; derived from the filename when omitted. */
  mime?: string;
  /** Extra request headers, such as the device token for host files. */
  headers?: Record<string, string>;
}

export interface SavedDownload {
  location: DownloadLocation;
  /** Human-readable location for 「已保存到 …」. */
  savedPath: string;
  /** Raw URI of the saved file. */
  uri: string;
  /** Final file name (without directories). */
  name: string;
  /** Bytes, when the file could report its size. */
  size?: number;
}

/** Human message for anything thrown by saveDownload/pickDownloadDirectory. */
export function describeDownloadError(error: unknown): string {
  if (error instanceof DownloadError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return '保存失败，请重试';
}

/* ------------------------------------------------------------- settings */

/** The saved download folder, or an empty object for the default target. */
export async function getDownloadSettings(hostKey?: string): Promise<DownloadSettings> {
  try {
    const key = downloadSettingsKey(hostKey);
    let raw = await AsyncStorage.getItem(key);
    if (raw === null && hostKey === undefined) {
      // 旧版全局下载位置归给升级后当前这台电脑（一次性）。
      const legacy = await AsyncStorage.getItem(LEGACY_DOWNLOAD_SETTINGS_KEY);
      if (legacy !== null) {
        raw = legacy;
        await AsyncStorage.setItem(key, legacy);
        await AsyncStorage.removeItem(LEGACY_DOWNLOAD_SETTINGS_KEY);
      }
    }
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    const record: Record<string, unknown> =
      parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const uri = typeof record.uri === 'string' ? record.uri.trim() : '';
    if (!uri) return {};
    const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : directoryNameFromUri(uri);
    return { directory: { uri, name } };
  } catch {
    return {};
  }
}

/** Remember a folder (null clears it) and return the new settings. */
export async function setDownloadDirectory(uri: string | null, name?: string): Promise<DownloadSettings> {
  const value = (uri ?? '').trim();
  if (!value) {
    await clearDownloadDirectory();
    return {};
  }
  const directory: DownloadDirectory = { uri: value, name: name?.trim() || directoryNameFromUri(value) };
  try {
    await AsyncStorage.setItem(downloadSettingsKey(), JSON.stringify(directory));
  } catch {
    // Unpersisted settings still apply for this launch, like the pairing meta.
  }
  return { directory };
}

/** Forget the picked folder: saves go back to the app directory + share sheet. */
export async function clearDownloadDirectory(): Promise<void> {
  try {
    await AsyncStorage.removeItem(downloadSettingsKey());
  } catch {
    // Nothing to clear.
  }
}

/* --------------------------------------------------------------- picker */

/**
 * Opens the system folder picker and remembers the choice. Returns null when
 * the user backed out. Android grants a persistent tree permission; the picker
 * is only offered where the URI can be reused (see downloadTarget).
 */
export async function pickDownloadDirectory(): Promise<DownloadDirectory | null> {
  if (Platform.OS !== 'android') {
    throw new DownloadError('unsupported', '当前系统不支持固定下载文件夹，文件会保存到应用目录并打开系统分享');
  }
  try {
    const directory = await Directory.pickDirectoryAsync();
    const uri = directory.uri;
    if (!uri) throw new DownloadError('unsupported', '无法读取所选文件夹');
    let name = '';
    try {
      name = directory.name?.trim() ?? '';
    } catch {
      name = '';
    }
    const settings = await setDownloadDirectory(uri, name || directoryNameFromUri(uri));
    return settings.directory ?? null;
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    if (isPickerCancel(error)) return null;
    throw new DownloadError('permission', '无法打开文件夹选择器：' + describeDownloadError(error));
  }
}

function isPickerCancel(error: unknown): boolean {
  if (error instanceof DownloadError) return error.code === 'cancelled';
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /cancel/i.test(message);
}

/* ----------------------------------------------------------------- save */

export interface SaveDownloadOptions {
  /**
   * Called with a 0–1 fraction while the bytes move (never after settle), plus
   * the byte counters when the route knows them — that is what lets the card
   * show a transfer rate.
   */
  onProgress?: (fraction: number, bytes?: { written: number; total?: number }) => void;
  /** Aborting it cancels the transfer; the partial file is deleted. */
  signal?: AbortSignal;
  /**
   * Called once when the transfer is done and the bytes start being written into
   * the picked folder. Both phases share the one bar (see WRITE_PHASE_START), so
   * the card uses this to say 写入 instead of showing a stale transfer rate.
   */
  onStage?: (stage: SaveStage) => void;
}

/** Which half of a save is running. */
export type SaveStage = 'transfer' | 'write';

/**
 * 一次保存开始时绑定的电脑上下文（用户 2026-12-22）。
 *
 * 下载可能在多台电脑之间切换之后才重试：如果每次重试都重新取「当前」加密通道，
 * 旧电脑的 URL 会被新电脑的通道判断成第三方链接（明文 + 旧 token），或者拿错
 * 通道。所以整次保存固定用开始那一刻的通道和 hostKey，切换电脑不会把它弄坏。
 */
interface DownloadContext {
  secure: SecureChannel | null;
  hostKey: string;
}

/**
 * Where the bar sits when the transfer hands over to writing the folder copy.
 *
 * A save into the picked folder is two passes over the same bytes: the network
 * transfer into the cache, then a local copy into the SAF document. Both used to
 * report 0 → 100 %, so the bar finished and immediately ran again (the copy of a
 * 75 MB file takes about a second). The transfer owns the first 85 % and the
 * copy the rest, which also leaves room for the card to say what it is doing.
 */
export const WRITE_PHASE_START = 0.85;

/**
 * Downloads `input.url` to the configured folder, or to the app directory and
 * the share sheet. Throws DownloadError with a `code` the UI can explain
 * (`'cancelled'` when the caller aborted).
 *
 * Progress and cancellation come from the SDK 58 downloader itself
 * (`DownloadOptions.onProgress` / `onProgress.signal` on
 * `File.downloadFileAsync`); a save into the picked folder adds the copy into the
 * SAF document, which reports its own progress on the tail of the same bar.
 */
export async function saveDownload(
  input: SaveDownloadInput,
  options?: SaveDownloadOptions | null,
): Promise<SavedDownload> {
  const url = (input.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) throw new DownloadError('unsupported', '这个链接不能保存到手机');
  const name = sanitizeFilename(input.filename || filenameFromUrl(url));
  const settings = await getDownloadSettings();
  const context: DownloadContext = { secure: getSecureChannel(), hostKey: getActiveHostKey() };
  const saved = downloadTarget(settings, Platform.OS) === 'directory' && settings.directory
    ? await saveIntoDirectory(settings.directory, name, { ...input, url }, options, context)
    : await saveWithShareSheet(name, { ...input, url }, options, context);
  await rememberDownload(saved, context.hostKey);
  return saved;
}

/** Maps the SDK downloader's byte counters onto a clamped 0–1 fraction. */
function progressReporter(onProgress?: (fraction: number, bytes?: { written: number; total?: number }) => void) {
  if (!onProgress) return undefined;
  return (data: { bytesWritten: number; totalBytes: number }) => onProgress(
    progressFraction(data.bytesWritten, data.totalBytes),
    // A -1 total means no Content-Length: the rate still works from written.
    { written: Math.max(0, data.bytesWritten), ...(data.totalBytes > 0 ? { total: data.totalBytes } : {}) },
  );
}

/**
 * Squeezes one phase's 0–1 into a slice of the card's bar.
 *
 * Used to lay the transfer and the folder copy end to end instead of letting
 * each of them drive the whole bar; `withBytes` is off for the copy, which has
 * no meaningful transfer rate.
 */
function phaseProgress(
  onProgress: SaveDownloadOptions['onProgress'],
  from: number,
  to: number,
  withBytes: boolean,
): SaveDownloadOptions['onProgress'] {
  if (!onProgress) return undefined;
  const span = to - from;
  return (fraction, bytes) => {
    const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
    onProgress(from + span * clamped, withBytes ? bytes : undefined);
  };
}

/** True when the download failed because the caller aborted it. */
function wasAborted(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (error as { name?: unknown } | null)?.name === 'AbortError';
}

function cancelled(): DownloadError {
  return new DownloadError('cancelled', '已取消保存');
}

function fileSize(file: File): number | undefined {
  try {
    const size = file.size;
    return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : undefined;
  } catch {
    return undefined;
  }
}

async function saveIntoDirectory(
  directory: DownloadDirectory,
  name: string,
  input: SaveDownloadInput & { url: string },
  options?: SaveDownloadOptions | null,
  context?: DownloadContext,
): Promise<SavedDownload> {
  const mime = input.mime ?? mimeForFilename(name);
  const tree = openTree(directory.uri);
  const finalName = uniqueFilename(name, listNames(tree));
  // SAF targets cannot be streamed into by the downloader, so the bytes come
  // down into the cache first and are then copied into the tree. The document is
  // only created once the download exists, so a cancelled or failed download
  // never leaves an empty file in the user's folder.
  const transfer = phaseProgress(options?.onProgress, 0, WRITE_PHASE_START, true);
  const temp = await downloadToCache(input, transfer ? { ...options, onProgress: transfer } : options, undefined, context);
  let target: File | undefined;
  let copied = false;
  try {
    const size = fileSize(temp);
    target = createFileIn(tree, finalName, mime);
    options?.onStage?.('write');
    if (size !== undefined && size <= SAF_BASE64_LIMIT) {
      // Small files: one base64 string is the cheapest write path.
      await target.write(await temp.base64(), { encoding: 'base64' });
    } else {
      // A 142 MB APK base64-encodes to a ~190 MB JS string and OOMs the app
      // (observed on a real save), so copy it through file handles in chunks.
      // No byte counters here: the disk copy rate is not the download rate, and
      // showing it would replace the last real speed with an absurd number.
      await copyThroughHandles(temp, target, phaseProgress(options?.onProgress, WRITE_PHASE_START, 1, false));
    }
    const written = fileSize(target);
    if (size !== undefined && written !== undefined && written !== size) {
      throw new DownloadError('write', '写入文件不完整：' + written + ' / ' + size + ' 字节');
    }
    copied = true;
    options?.onProgress?.(1);
    return {
      location: 'directory',
      savedPath: directory.name + '/' + finalName,
      uri: target.uri,
      name: finalName,
      ...(fileSize(target) === undefined ? {} : { size: fileSize(target) }),
    };
  } catch (error) {
    if (target) {
      try {
        target.delete();
      } catch {
        // Leaving a partial file is worse than a failed delete.
      }
    }
    if (wasAborted(error, options?.signal)) {
      // Cancelling is a decision, not a drop: nothing to resume later.
      deleteQuietly(temp);
      throw cancelled();
    }
    throw error instanceof DownloadError
      ? error
      : new DownloadError('write', '写入文件失败：' + describeDownloadError(error));
  } finally {
    // A failed copy keeps the downloaded bytes: the next attempt resumes them.
    if (copied) deleteQuietly(temp);
  }
}

/**
 * Copy a cached download into a SAF document without holding it in JS memory.
 * `FileMode.ReadWrite` is not supported for `content://` URIs, but the
 * one-directional modes are.
 */
async function copyThroughHandles(
  source: File,
  target: File,
  onProgress?: (fraction: number, bytes?: { written: number; total?: number }) => void,
): Promise<void> {
  const total = fileSize(source) ?? 0;
  const reader = source.open(FileMode.ReadOnly);
  let writer: ReturnType<File['open']> | undefined;
  let written = 0;
  try {
    writer = target.open(FileMode.WriteOnly);
    for (;;) {
      const chunk = await reader.readBytes(COPY_CHUNK_BYTES);
      if (chunk.length === 0) break;
      await writer.writeBytes(chunk);
      written += chunk.length;
      if (total > 0) onProgress?.(progressFraction(written, total), { written, total });
      if (total > 0 && written >= total) break;
      if (total === 0 && chunk.length < COPY_CHUNK_BYTES) break;
    }
  } finally {
    try {
      writer?.close();
    } catch {
      // A failed close must not mask the copy error.
    }
    try {
      reader.close();
    } catch {
      // Same.
    }
  }
}

async function saveWithShareSheet(
  name: string,
  input: SaveDownloadInput & { url: string },
  options?: SaveDownloadOptions | null,
  context?: DownloadContext,
): Promise<SavedDownload> {
  const folder = new Directory(Paths.document, DOWNLOAD_FOLDER);
  try {
    folder.create({ idempotent: true, intermediates: true });
  } catch {
    // The folder exists (or the app cannot create it; the download reports it).
  }
  const finalName = uniqueFilename(name, listNames(folder));
  const target = new File(folder, finalName);
  let saved: File;
  try {
    // Same resumable path as a SAF save, written straight into the final file:
    // a dropped transfer leaves its bytes there and the retry asks for the tail.
    saved = await downloadToCache(input, options, target, context);
    options?.onProgress?.(1);
  } catch (error) {
    // A cancelled download leaves a partial file behind: remove it.
    deleteQuietly(target);
    if (wasAborted(error, options?.signal)) throw cancelled();
    throw error instanceof DownloadError
      ? error
      : new DownloadError('network', '下载失败：' + describeDownloadError(error));
  }
  try {
    if (await Sharing.isAvailableAsync()) {
      // iOS appends the MIME's preferred extension to the filename, so the
      // type is only pinned on Android; the extension already identifies it.
      await Sharing.shareAsync(saved.uri, {
        dialogTitle: '保存文件',
        ...(Platform.OS === 'android' ? { mimeType: input.mime ?? mimeForFilename(finalName) } : {}),
      });
    }
  } catch {
    // Closing the share sheet keeps the local copy in the app directory.
  }
  return {
    location: 'share',
    savedPath: '应用目录/' + DOWNLOAD_FOLDER + '/' + finalName,
    uri: saved.uri,
    name: finalName,
    ...(fileSize(saved) === undefined ? {} : { size: fileSize(saved) }),
  };
}

/** Downloads into the cache so the bytes can be handed to a SAF document. */
/**
 * Downloads `input.url` into the cache, resuming what an earlier attempt left
 * behind.
 *
 * `File.downloadFileAsync` always writes a fresh file from byte zero, so a drop
 * on a relayed link meant re-sending 75 MB. This streams the body instead and
 * keeps a `.part` file per URL: the next attempt asks for `Range: bytes=N-` and
 * the host answers 206 with just the tail. The partial survives the attempt (and
 * the app), so a reconnect continues where the transfer stopped.
 */
async function downloadToCache(
  input: SaveDownloadInput & { url: string },
  options?: SaveDownloadOptions | null,
  destination?: File,
  context?: DownloadContext,
): Promise<File> {
  // A share-sheet save writes straight into the file the sheet will show; a SAF
  // save assembles a cache copy first because content:// cannot be streamed into.
  const partial = destination ?? new File(Paths.cache, 'dsh-download-part-' + partialKey(input.url));
  const expected = await expectedDownloadSize(input);
  const attempts = 3;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await downloadAttempt(input, partial, expected, options, context);
    } catch (error) {
      if (wasAborted(error, options?.signal)) {
        deleteQuietly(partial);
        throw cancelled();
      }
      lastError = error;
      if (attempt >= attempts) break;
      // A dropped socket is the expected failure here: wait a moment, then ask
      // for the tail from wherever the file stopped.
      await new Promise((resolve) => setTimeout(resolve, attempt * 600));
    }
  }
  if (lastError instanceof DownloadError) throw lastError;
  throw new DownloadError('network', '下载失败：' + describeDownloadError(lastError));
}

/**
 * Expected total for host-served files, checked again after the transfer.
 *
 * The host's file endpoint always answers a one-byte range with the total, so
 * the app can prove a saved APK has every byte instead of trusting a downloader
 * that stopped early. Third-party links are left unprobed (HEAD is not promised
 * by every site); their streaming response still carries a length when given.
 */
async function expectedDownloadSize(input: SaveDownloadInput & { url: string }): Promise<number | undefined> {
  if (typeof input.headers?.Authorization !== 'string' || input.headers.Authorization.length === 0) return undefined;
  try {
    return await probeFileSize({ url: input.url, headers: input.headers, mode: 'range' });
  } catch {
    return undefined;
  }
}

/** Stable per-URL name, so a retry finds the bytes the last attempt saved. */
function partialKey(url: string): string {
  let hash = 0;
  for (let index = 0; index < url.length; index += 1) {
    hash = (hash * 31 + url.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(16) + '-' + url.length.toString(16);
}

/**
 * `expo/fetch`, when the runtime has it.
 *
 * It is the only fetch here that exposes a streaming body, which is what makes a
 * resume possible; the app runtime always has it.
 */
async function streamFetch(): Promise<typeof fetch | undefined> {
  try {
    const module = await import('expo/fetch');
    return typeof module.fetch === 'function' ? (module.fetch as typeof fetch) : undefined;
  } catch {
    return undefined;
  }
}

/** One streamed attempt; throws on a transport error and keeps the partial. */
async function downloadAttempt(
  input: SaveDownloadInput & { url: string },
  partial: File,
  expected: number | undefined,
  options?: SaveDownloadOptions | null,
  context?: DownloadContext,
): Promise<File> {
  let have = fileSize(partial) ?? 0;
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  const streaming = await streamFetch();
  // 本机电脑端的文件走端到端加密通道（/v1/e2e/blob）：native 下载器和
  // expo/fetch 都解不了密，只能用 secure-session 返回的解密流。
  // 用保存开始时绑定的通道，而不是「现在」的通道：中途切了电脑也不能拿错。
  let secure = context !== undefined ? context.secure : getSecureChannel();
  // 同一台电脑的通道可能被重建（重连 / 会话轮换）：重试时换成这台电脑当前的
  // 通道，否则拿着已经失效的旧会话会一直失败/反复重试，下载看起来就变慢了。
  // 只有当前电脑仍是开始保存的那一台时才换；切到别的电脑绝不能借用它的通道。
  if (context !== undefined && getActiveHostKey() === context.hostKey) {
    const current = getSecureChannel();
    if (current !== null) secure = current;
  }
  // 只要 URL 属于任何一台配对过的电脑，就必须走它自己的加密通道；当前绑定的通道
  // 不匹配时宁可报错也不退回明文（那会把 token 发出去）。
  const knownHostOrigins = getKnownHostOrigins();
  const hostUrl = isHostV1Url(input.url, knownHostOrigins) ||
    (secure !== null && isHostV1Url(input.url, secure.origins));
  const secureParts = secure !== null ? splitHostUrl(input.url, secure.origins) : null;
  if (hostUrl && secureParts === null) {
    throw new DownloadError('network', '正在重新建立加密连接，请稍后重试');
  }
  // Nothing to resume: hand the whole transfer to the native downloader.
  //
  // The JS streaming loop below costs one bridge crossing per chunk and measured
  // ~5.8 MB/s on a link that does 98 MB/s (phone browser, same host, same file);
  // `downloadFileAsync` runs the body through OkHttp in native code and reaches
  // line rate. Streaming stays for the resume case, where only an append after
  // `Range: bytes=N-` can continue a file that already has bytes.
  if (have === 0 && secureParts === null) {
    const reporter = progressReporter(options?.onProgress);
    try {
      await File.downloadFileAsync(input.url, partial, {
        headers,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(reporter ? { onProgress: reporter } : {}),
      });
      const size = fileSize(partial) ?? 0;
      if (size === 0) throw new DownloadError('network', '下载失败：服务器没有返回内容');
      const verdict = sizeVerdict(size, expected);
      if (verdict === 'short') {
        throw new DownloadError('network', '下载不完整：收到 ' + size + ' / ' + expected + ' 字节');
      }
      if (verdict === 'long') {
        deleteQuietly(partial);
        throw new DownloadError('network', '下载内容长度不符，已重新开始');
      }
      options?.onProgress?.(1, { written: size, ...(expected === undefined ? {} : { total: expected }) });
      return partial;
    } catch (error) {
      if (wasAborted(error, options?.signal)) throw error;
      // Some bytes may have landed before the drop: read the size again. The
      // old `have` is still 0 here, and reusing it would append a whole second
      // copy instead of asking only for the missing tail.
      have = fileSize(partial) ?? 0;
      if (have === 0) throw error;
      if (expected !== undefined && have > expected) {
        deleteQuietly(partial);
        throw new DownloadError('network', '下载内容长度不符，已重新开始');
      }
    }
  }
  // Outside the app runtime (tests, an SDK without expo/fetch) there is no
  // streaming body and no append handle: fall back to the SDK downloader, which
  // cannot resume but still saves the file.
  if (secureParts === null && (streaming === undefined || typeof partial.open !== 'function')) {
    const reporter = progressReporter(options?.onProgress);
    const saved = await File.downloadFileAsync(input.url, partial, {
      headers,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(reporter ? { onProgress: reporter } : {}),
    });
    const size = fileSize(saved) ?? 0;
    if (size === 0) throw new DownloadError('network', '下载失败：服务器没有返回内容');
    const verdict = sizeVerdict(size, expected);
    if (verdict === 'short') {
      throw new DownloadError('network', '下载不完整：收到 ' + size + ' / ' + expected + ' 字节');
    }
    if (verdict === 'long') {
      deleteQuietly(saved);
      throw new DownloadError('network', '下载内容长度不符，已重新开始');
    }
    return saved;
  }
  if (have > 0) headers.Range = 'bytes=' + have + '-';
  type DownloadResponse = {
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?(): Promise<void> } } | null;
    arrayBuffer(): Promise<ArrayBuffer>;
  };
  const response: DownloadResponse = secureParts !== null
    ? await secure!.fetchBlob(secureParts.path, secureParts.query, headers.Range, options?.signal, secureParts.origin)
    : await streaming!(input.url, {
        headers,
        ...(options?.signal ? { signal: options.signal } : {}),
      }) as unknown as DownloadResponse;
  if (!response.ok && response.status !== 416) {
    throw new DownloadError('network', '下载失败：服务器返回 HTTP ' + response.status);
  }
  const plan = resumePlan({
    have,
    status: response.status,
    contentRange: response.headers.get('content-range'),
    contentLength: response.headers.get('content-length'),
  });
  if (plan.restart) {
    deleteQuietly(partial);
    throw new DownloadError('network', '下载断点已失效，正在重新下载');
  }
  if (plan.complete) {
    const size = fileSize(partial) ?? 0;
    const verdict = sizeVerdict(size, expected ?? plan.total);
    if (verdict !== 'short' && verdict !== 'long') return partial;
    deleteQuietly(partial);
    throw new DownloadError('network', verdict === 'short'
      ? '下载不完整：收到 ' + size + ' / ' + (expected ?? plan.total) + ' 字节'
      : '下载内容长度不符，已重新开始');
  }
  if (plan.truncate) deleteQuietly(partial);

  const expectedTotal = plan.total ?? expected;
  let written = plan.start;
  const report = (bytes: number) => {
    if (expectedTotal === undefined) return;
    options?.onProgress?.(progressFraction(bytes, expectedTotal), { written: bytes, total: expectedTotal });
  };
  report(written);

  const reader = response.body?.getReader();
  if (reader === undefined) {
    // No streaming body: the whole payload arrives at once.
    const buffer = new Uint8Array(await response.arrayBuffer());
    const file = partial;
    if (plan.start > 0 && file.exists) {
      const handle = file.open(FileMode.Append);
      try {
        await handle.writeBytes(buffer);
      } finally {
        try {
          handle.close();
        } catch {
          // A failed close must not mask the transfer error.
        }
      }
    } else {
      if (file.exists) file.delete();
      await file.write(buffer);
    }
    const size = fileSize(file) ?? (plan.start + buffer.length);
    if (size === 0) throw new DownloadError('network', '下载失败：服务器没有返回内容');
    const verdict = sizeVerdict(size, expectedTotal);
    if (verdict === 'short') {
      throw new DownloadError('network', '下载不完整：收到 ' + size + ' / ' + expectedTotal + ' 字节');
    }
    if (verdict === 'long') {
      deleteQuietly(file);
      throw new DownloadError('network', '下载内容长度不符，已重新开始');
    }
    options?.onProgress?.(expectedTotal === undefined ? 1 : progressFraction(size, expectedTotal), { written: size, ...(expectedTotal === undefined ? {} : { total: expectedTotal }) });
    return file;
  }

  const handle = partial.open(FileMode.Append);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.length === 0) continue;
      await handle.writeBytes(value);
      written += value.length;
      report(written);
    }
  } finally {
    try {
      handle.close();
    } catch {
      // A failed close must not mask the transfer error.
    }
  }
  const finalSize = fileSize(partial) ?? written;
  const verdict = sizeVerdict(finalSize, expectedTotal);
  if (verdict === 'short') {
    throw new DownloadError('network', '下载不完整：收到 ' + finalSize + ' / ' + expectedTotal + ' 字节');
  }
  if (verdict === 'long') {
    deleteQuietly(partial);
    throw new DownloadError('network', '下载内容长度不符，已重新开始');
  }
  options?.onProgress?.(1, { written: finalSize, ...(expectedTotal === undefined ? {} : { total: expectedTotal }) });
  return partial;
}

function listNames(directory: Directory): string[] {
  try {
    return directory.list().map((entry) => entry.name);
  } catch {
    // A folder we cannot list (revoked grant) still gets a sanitized name.
    return [];
  }
}

function openTree(uri: string): Directory {
  try {
    return new Directory(uri);
  } catch {
    throw new DownloadError('permission', '所选下载文件夹已失效，请重新选择');
  }
}

function createFileIn(tree: Directory, name: string, mime: string): File {
  try {
    return tree.createFile(name, mime);
  } catch {
    throw new DownloadError('permission', '无法写入所选文件夹，请在设置里重新选择下载位置');
  }
}

function deleteQuietly(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // Cache cleanup is best effort.
  }
}

/* -------------------------------------------------------------- history */

/** True when the saved file is still on the phone (silently false otherwise). */
export function downloadFileExists(path: string): boolean {
  try {
    return new File(path).exists;
  } catch {
    return false;
  }
}

/**
 * Opens an already saved file through the system sheet — the 「打开」 action of
 * the history rows and of a card that already shows 已下载. Throws a
 * DownloadError with a message the caller can show when the platform cannot
 * open it (the file is gone, or sharing is unavailable).
 */
export async function openSavedDownload(path: string): Promise<void> {
  const uri = (path ?? '').trim();
  if (!uri) throw new DownloadError('unsupported', '找不到已保存的文件');
  if (!(await Sharing.isAvailableAsync())) throw new DownloadError('unsupported', '此设备无法打开已保存的文件');
  await Sharing.shareAsync(uri, { dialogTitle: '打开文件' });
}

/** The stored list, newest first (never throws). */
export async function loadDownloadHistory(hostKey?: string): Promise<DownloadRecord[]> {
  const scope = sanitizeHostScope(hostKey ?? getActiveHostKey());
  try {
    let raw = await AsyncStorage.getItem(hostScopedKey(DOWNLOAD_HISTORY_KEY_PREFIX, scope));
    if (raw === null) {
      // 旧版只有一份全局历史：第一次读时归给这台电脑。
      const legacy = await AsyncStorage.getItem(LEGACY_DOWNLOAD_HISTORY_KEY);
      if (legacy !== null) {
        raw = legacy;
        await AsyncStorage.setItem(hostScopedKey(DOWNLOAD_HISTORY_KEY_PREFIX, scope), legacy);
        await AsyncStorage.removeItem(LEGACY_DOWNLOAD_HISTORY_KEY);
      }
    }
    return raw ? readDownloadRecords(raw) : [];
  } catch {
    return [];
  }
}

/** Persists the list (capped); a failed write must not break saving. */
export async function saveDownloadHistory(list: readonly DownloadRecord[], hostKey?: string): Promise<void> {
  const scope = sanitizeHostScope(hostKey ?? getActiveHostKey());
  try {
    await AsyncStorage.setItem(
      hostScopedKey(DOWNLOAD_HISTORY_KEY_PREFIX, scope),
      JSON.stringify(list.slice(0, DOWNLOAD_HISTORY_LIMIT)),
    );
  } catch {
    // History is a convenience only.
  }
}

/** Appends one successful save (newest first, capped). */
async function rememberDownload(saved: SavedDownload, hostKey?: string): Promise<void> {
  const record: DownloadRecord = {
    id: randomUuid(),
    name: saved.name,
    path: saved.uri,
    ...(saved.size === undefined ? {} : { size: saved.size }),
    at: Date.now(),
    target: saved.location === 'directory' ? 'folder' : 'share',
  };
  const list = await loadDownloadHistory(hostKey);
  await saveDownloadHistory(appendDownloadRecord(list, record), hostKey);
}

/**
 * The stored list with entries whose file disappeared dropped — silently, and
 * persisted so the pruned list stays pruned.
 */
export async function loadPrunedDownloadHistory(hostKey?: string): Promise<DownloadRecord[]> {
  const list = await loadDownloadHistory(hostKey);
  const alive = pruneDownloadRecords(list, downloadFileExists);
  if (alive.length !== list.length) await saveDownloadHistory(alive, hostKey);
  return alive;
}

/** Deletes the file (best effort) and its record; returns the new list. */
export async function deleteDownloadRecord(id: string, hostKey?: string): Promise<DownloadRecord[]> {
  const list = await loadDownloadHistory(hostKey);
  const target = list.find((entry) => entry.id === id);
  if (target) {
    try {
      const file = new File(target.path);
      if (file.exists) file.delete();
    } catch {
      // A missing or revoked file only drops its record.
    }
  }
  const next = removeDownloadRecord(list, id);
  await saveDownloadHistory(next, hostKey);
  return next;
}

/** Clears the list only; the files stay on the phone. */
export async function clearDownloadHistory(hostKey?: string): Promise<void> {
  const scope = sanitizeHostScope(hostKey ?? getActiveHostKey());
  try {
    await AsyncStorage.removeItem(hostScopedKey(DOWNLOAD_HISTORY_KEY_PREFIX, scope));
  } catch {
    // Nothing to clear.
  }
}
