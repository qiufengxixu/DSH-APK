import type { WorkspaceDiff } from './types';

/**
 * Absolute `https?://` URL, or a protocol-relative `//host/…` one upgraded to
 * https. Returns undefined for anything that is not a web URL.
 */
export function remoteUrl(value: string | null | undefined): string | undefined {
  const text = (value ?? '').trim().replace(/^<|>$/g, '');
  if (!text) return undefined;
  if (/^https?:\/\//i.test(text)) return text;
  // Protocol-relative URLs inherit the page's scheme; on the phone that is https.
  if (/^\/\/[^/\s]/.test(text)) return 'https:' + text;
  return undefined;
}

/** True for web URLs, including protocol-relative ones. */
export function isRemoteUrl(value: string | null | undefined): boolean {
  return remoteUrl(value) !== undefined;
}

/** Resolve only web links externally; all desktop paths go through scoped host IO. */
export function desktopPath(value: string): string | undefined {
  let path = value.trim().replace(/^<|>$/g, '');
  // `//cdn/host` and `https://…` are remote files, never workspace paths.
  if (isRemoteUrl(path)) return undefined;
  if (/^(data:|mailto:|tel:|#)/i.test(path)) return undefined;
  if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path) && !/^file:/i.test(path)) return undefined;
  path = path.replace(/^file:\/\//i, '').replace(/^\/([a-z]:[\\/])/i, '$1').replace(/#L?\d+(?:[-:]L?\d+)?$/i, '');
  try { return decodeURIComponent(path); } catch { return path; }
}
export function workspaceFileUrl(base: string, sessionId: string, path: string): string {
  return base.replace(/\/+$/, '') + '/v1/sessions/' + encodeURIComponent(sessionId) + '/file?format=bytes&path=' + encodeURIComponent(path);
}
export function isImagePath(path: string): boolean { return /\.(png|jpe?g|webp|gif|bmp|avif)(?:[?#]|$)/i.test(path); }

/**
 * The name a saved file must get: always the last segment of the real path.
 *
 * A deliverable's `label` is a human description ("DSH Remote App 0.3.50（…）"),
 * never a file name — saving under the label produced files the phone could not
 * open, and only when the download started from the card instead of the viewer.
 */
export function fileNameFromPath(path: string): string {
  const segments = path.split(/[\\/]/).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? path;
}
export function unifiedDiff(diff: WorkspaceDiff): string {
  if (diff.kind !== 'text' || !diff.hunks?.length) return '';
  return ['--- a/' + (diff.path ?? 'file'), '+++ b/' + (diff.path ?? 'file'), ...diff.hunks.flatMap(h => [
    `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines,
  ])].join('\n');
}
