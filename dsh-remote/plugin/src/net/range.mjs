/**
 * One `Range: bytes=…` header, resolved against a known file size.
 *
 * Resumable downloads need `206 Partial Content`; everything else in the plugin
 * keeps serving whole files. Only single ranges are honoured — a multi-range
 * request would need `multipart/byteranges`, which no client here asks for and
 * which would complicate the streaming path.
 */

/**
 * @typedef {{ start: number, end: number }} ByteRange
 * @typedef {ByteRange | 'invalid' | undefined} RangeResult
 */

/**
 * @param {string | undefined | null} header the raw `Range` header
 * @param {number} size total file size in bytes
 * @returns {RangeResult} the range to serve, `'invalid'` when the header cannot
 *   be satisfied (callers answer `416`), or `undefined` when no range was asked
 *   (callers answer `200` with the whole file).
 */
export function parseByteRange(header, size) {
  if (typeof header !== 'string') return undefined;
  const value = header.trim();
  if (value.length === 0) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  // Anything else — another unit, several ranges, junk — is refused rather than
  // silently answered with the full body, which would restart the download.
  if (match === null) return 'invalid';
  if (!Number.isInteger(size) || size <= 0) return 'invalid';

  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return 'invalid';

  if (rawStart === '') {
    // Suffix range: the last N bytes.
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isFinite(start) || start >= size) return 'invalid';
  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (!Number.isFinite(end) || end < start) return 'invalid';
  return { start, end };
}
