/**
 * Unit tests for the download naming/target rules (lib/download-files.ts).
 *
 * Run: node --test src/lib/__tests__/download-files.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FALLBACK_DIRECTORY_NAME,
  FALLBACK_FILENAME,
  clampProgress,
  directoryNameFromUri,
  downloadTarget,
  fileNameFromUri,
  filenameFromUrl,
  formatProgress,
  mimeForFilename,
  progressFraction,
  sanitizeFilename,
  uniqueFilename,
} from '../download-files.ts';

test('sanitizeFilename keeps a single safe path segment', () => {
  assert.equal(sanitizeFilename('report.pdf'), 'report.pdf');
  assert.equal(sanitizeFilename('C:\\Users\\me\\Desktop\\report.pdf'), 'report.pdf');
  assert.equal(sanitizeFilename('/sdcard/Download/截图 1.png'), '截图 1.png');
  assert.equal(sanitizeFilename('a/b\\c.txt'), 'c.txt');
  // Reserved characters become underscores, whitespace collapses.
  assert.equal(sanitizeFilename('my:file*?"<>|.txt'), 'my_file______.txt');
  assert.equal(sanitizeFilename('  两个   空格  '), '两个 空格');
  // Trailing dots/spaces and leading dots would be rejected by SAF/Windows.
  assert.equal(sanitizeFilename('.hidden'), 'hidden');
  assert.equal(sanitizeFilename('name.  '), 'name');
  assert.equal(sanitizeFilename('..'), FALLBACK_FILENAME);
  assert.equal(sanitizeFilename(''), FALLBACK_FILENAME);
  assert.equal(sanitizeFilename(undefined), FALLBACK_FILENAME);
  assert.equal(sanitizeFilename(null, 'file'), 'file');
});

test('sanitizeFilename cuts long names but keeps the extension', () => {
  const long = sanitizeFilename('x'.repeat(200) + '.pdf');
  assert.ok(long.length <= 96);
  assert.ok(long.endsWith('.pdf'));
  const noExtension = sanitizeFilename('y'.repeat(200));
  assert.equal(noExtension.length, 96);
});

test('filenameFromUrl decodes the last segment and drops the query', () => {
  assert.equal(filenameFromUrl('https://host/files/%E6%8A%A5%E5%91%8A.pdf?sig=abc'), '报告.pdf');
  assert.equal(filenameFromUrl('https://host/a/b/photo%201.jpg#preview'), 'photo 1.jpg');
  assert.equal(filenameFromUrl('https://host/'), FALLBACK_FILENAME);
  assert.equal(filenameFromUrl('https://host'), FALLBACK_FILENAME);
  assert.equal(filenameFromUrl(''), FALLBACK_FILENAME);
  // A malformed escape must not throw.
  assert.equal(filenameFromUrl('https://host/bad%E0%A4%A.txt'), 'bad%E0%A4%A.txt');
});

test('fileNameFromUri reads file:// and SAF content:// URIs', () => {
  assert.equal(fileNameFromUri('file:///data/user/0/app/files/downloads/report.pdf'), 'report.pdf');
  assert.equal(
    fileNameFromUri('content://com.android.externalstorage.documents/tree/primary%3ADownload/document/primary%3ADownload%2F%E6%8A%A5%E5%91%8A.pdf'),
    '报告.pdf',
  );
  assert.equal(fileNameFromUri(''), '');
});

test('uniqueFilename appends （1）, （2）… before the extension', () => {
  assert.equal(uniqueFilename('a.pdf', []), 'a.pdf');
  assert.equal(uniqueFilename('a.pdf', ['a.pdf']), 'a（1）.pdf');
  assert.equal(uniqueFilename('a.pdf', ['a.pdf', 'a（1）.pdf']), 'a（2）.pdf');
  assert.equal(uniqueFilename('a.pdf', new Set(['a.pdf', 'a（2）.pdf'])), 'a（1）.pdf');
  // No extension: the counter goes at the end.
  assert.equal(uniqueFilename('README', ['README']), 'README（1）');
  // Dots earlier in the name are not the extension boundary.
  assert.equal(uniqueFilename('v1.2 notes.txt', ['v1.2 notes.txt']), 'v1.2 notes（1）.txt');
});

test('downloadTarget falls back to the share sheet unless Android has a folder', () => {
  const directory = { uri: 'content://tree/primary%3ADownload', name: 'Download' };
  assert.equal(downloadTarget({ directory }, 'android'), 'directory');
  assert.equal(downloadTarget({ directory }, 'ios'), 'share');
  assert.equal(downloadTarget({}, 'android'), 'share');
  assert.equal(downloadTarget(null, 'android'), 'share');
  assert.equal(downloadTarget(undefined, 'web'), 'share');
  // A stored directory without a URI never wins.
  assert.equal(downloadTarget({ directory: { uri: '', name: 'x' } }, 'android'), 'share');
});

test('directoryNameFromUri prefers the readable folder name', () => {
  assert.equal(directoryNameFromUri('content://com.android.externalstorage.documents/tree/primary%3ADownload'), 'Download');
  assert.equal(directoryNameFromUri('content://x/tree/primary%3A%E4%B8%8B%E8%BD%BD'), '下载');
  assert.equal(directoryNameFromUri('content://x/tree/primary%3ADownload%2Fsub'), 'sub');
  assert.equal(directoryNameFromUri('file:///data/user/0/app/files/MyFolder'), 'MyFolder');
  assert.equal(directoryNameFromUri(''), FALLBACK_DIRECTORY_NAME);
});

test('mimeForFilename maps common extensions and defaults safely', () => {
  assert.equal(mimeForFilename('a.PNG'), 'image/png');
  assert.equal(mimeForFilename('report.pdf'), 'application/pdf');
  assert.equal(mimeForFilename('notes.md'), 'text/markdown');
  assert.equal(mimeForFilename('archive.zip?x=1'), 'application/zip');
  assert.equal(mimeForFilename('noext'), 'application/octet-stream');
  assert.equal(mimeForFilename(''), 'application/octet-stream');
});

/* ------------------------------------------------------------- progress */

test('progress fractions are clamped and formatted', () => {
  assert.equal(clampProgress(0), 0);
  assert.equal(clampProgress(0.5), 0.5);
  assert.equal(clampProgress(1), 1);
  assert.equal(clampProgress(1.4), 1);
  assert.equal(clampProgress(-0.2), 0);
  assert.equal(clampProgress(Number.NaN), 0);
  assert.equal(clampProgress(Number.POSITIVE_INFINITY), 0);

  assert.equal(formatProgress(0), '0%');
  assert.equal(formatProgress(0.5), '50%');
  assert.equal(formatProgress(0.678), '68%');
  assert.equal(formatProgress(1), '100%');
  assert.equal(formatProgress(1.7), '100%');
  assert.equal(formatProgress(Number.NaN), '0%');
});

test('byte counters become a 0–1 fraction and survive an unknown size', () => {
  assert.equal(progressFraction(0, 100), 0);
  assert.equal(progressFraction(50, 100), 0.5);
  assert.equal(progressFraction(100, 100), 1);
  assert.equal(progressFraction(150, 100), 1);
  assert.equal(progressFraction(5, -1), 0, 'no Content-Length stays at zero');
  assert.equal(progressFraction(Number.NaN, 100), 0);
});
