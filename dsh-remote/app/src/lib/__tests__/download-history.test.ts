/**
 * Unit tests for the 「已下载」 records (lib/download-history.ts).
 *
 * Run: node --test src/lib/__tests__/download-history.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DOWNLOAD_HISTORY_LIMIT,
  appendDownloadRecord,
  downloadMatchKey,
  findDownloadRecord,
  formatFileSize,
  pruneDownloadRecords,
  readDownloadRecords,
  removeDownloadRecord,
  type DownloadRecord,
} from '../download-history.ts';

const record = (id: string, extra: Partial<DownloadRecord> = {}): DownloadRecord => ({
  id,
  name: id + '.apk',
  path: 'file:///documents/downloads/' + id + '.apk',
  size: 1024,
  at: 100,
  target: 'share',
  ...extra,
});

test('appending keeps newest first, replaces an id and caps the list', () => {
  const first = appendDownloadRecord([], record('a'));
  assert.deepEqual(first.map((entry) => entry.id), ['a']);

  const second = appendDownloadRecord(first, record('b'));
  assert.deepEqual(second.map((entry) => entry.id), ['b', 'a'], 'newest first');

  const replaced = appendDownloadRecord(second, record('a', { at: 200 }));
  assert.deepEqual(replaced.map((entry) => entry.id), ['a', 'b']);
  assert.equal(replaced[0]?.at, 200, 'the newer copy wins');

  const many = Array.from({ length: DOWNLOAD_HISTORY_LIMIT + 20 }, (_, index) => record('r' + index));
  const capped = many.reduce((list, entry) => appendDownloadRecord(list, entry), [] as DownloadRecord[]);
  assert.equal(capped.length, DOWNLOAD_HISTORY_LIMIT);
  assert.equal(capped[0]?.id, 'r' + (DOWNLOAD_HISTORY_LIMIT + 19), 'the newest kept');
  assert.equal(capped.at(-1)?.id, 'r20', 'the oldest kept entry');
});

test('pruning drops entries whose file is gone and keeps the order', () => {
  const list = [record('a'), record('b'), record('c')];
  const kept = pruneDownloadRecords(list, (path) => !path.includes('/b.'));
  assert.deepEqual(kept.map((entry) => entry.id), ['a', 'c']);

  // A checker that throws counts as missing.
  const safe = pruneDownloadRecords(list, () => {
    throw new Error('revoked');
  });
  assert.deepEqual(safe, []);
});

test('removing an entry only drops its record', () => {
  const list = [record('a'), record('b')];
  assert.deepEqual(removeDownloadRecord(list, 'a').map((entry) => entry.id), ['b']);
  assert.deepEqual(removeDownloadRecord(list, 'missing').map((entry) => entry.id), ['a', 'b']);
});

test('stored JSON is parsed tolerantly', () => {
  const stored = JSON.stringify([
    { id: 'a', name: 'a.apk', path: 'file:///a.apk', size: 10, at: 5, target: 'folder' },
    { id: 'b', path: 'file:///b.apk', at: 6 },
    { name: 'no path' },
    'junk',
    null,
  ]);
  const list = readDownloadRecords(stored);
  assert.deepEqual(list.map((entry) => entry.id), ['a', 'b']);
  assert.equal(list[0]?.target, 'folder');
  assert.equal(list[1]?.name, 'b.apk', 'name falls back to the file name');
  assert.equal(list[1]?.target, 'share');

  assert.deepEqual(readDownloadRecords('not json'), []);
  assert.deepEqual(readDownloadRecords(undefined), []);
  assert.deepEqual(readDownloadRecords('{}'), []);
});

test('file sizes are compact and human readable', () => {
  assert.equal(formatFileSize(640), '640 B');
  assert.equal(formatFileSize(1024), '1 KB');
  assert.equal(formatFileSize(1536), '1.5 KB');
  assert.equal(formatFileSize(1_258_291), '1.2 MB');
  assert.equal(formatFileSize(3_221_225_472), '3 GB');
  assert.equal(formatFileSize(undefined), '');
  assert.equal(formatFileSize(Number.NaN), '');
});

test('keys normalise separators, file:// prefixes, escapes and case', () => {
  assert.equal(downloadMatchKey('file:///documents/Downloads/A.pdf'), '/documents/downloads/a.pdf');
  assert.equal(downloadMatchKey('C:\\Users\\me\\a.pdf'), downloadMatchKey('c:/users/me/a.pdf'));
  assert.equal(downloadMatchKey('  <work/a.pdf> '), 'work/a.pdf');
  assert.equal(downloadMatchKey('content://tree/primary%3ADownload/b.pdf'), downloadMatchKey('content://tree/primary:Download/b.pdf'));
  assert.equal(downloadMatchKey('work/a.pdf/'), 'work/a.pdf');
  assert.equal(downloadMatchKey(''), '');
  assert.equal(downloadMatchKey(undefined), '');
  assert.equal(downloadMatchKey('100%/a.pdf'), '100%/a.pdf', 'a stray % is kept as typed');
});

test('matching a card key against the stored records is tolerant', () => {
  const list: DownloadRecord[] = [
    record('report', { name: 'report.pdf', path: 'file:///documents/downloads/report.pdf' }),
    record('win', { name: 'a.ts', path: 'C:\\Users\\me\\Downloads\\src\\a.ts' }),
  ];

  // The host path never equals the saved URI, so the trailing name decides.
  assert.equal(findDownloadRecord(list, 'work/2024/report.pdf')?.id, 'report');
  assert.equal(findDownloadRecord(list, 'report.pdf')?.id, 'report');
  // The stored URI itself (and the same path with other separators/case).
  assert.equal(findDownloadRecord(list, 'file:///documents/downloads/report.pdf')?.id, 'report');
  assert.equal(findDownloadRecord(list, 'c:/users/ME/downloads/src/a.ts')?.id, 'win');
  assert.equal(findDownloadRecord(list, 'a.ts')?.id, 'win');
  // Only the directories differ: the stored path ends with the key.
  assert.equal(findDownloadRecord(list, 'downloads/report.pdf')?.id, 'report');

  assert.equal(findDownloadRecord(list, 'other.pdf'), undefined);
  assert.equal(findDownloadRecord([], 'report.pdf'), undefined);
  assert.equal(findDownloadRecord(list, ''), undefined);
  assert.equal(findDownloadRecord(list, undefined), undefined);
  assert.equal(findDownloadRecord(null, 'report.pdf'), undefined);
});
