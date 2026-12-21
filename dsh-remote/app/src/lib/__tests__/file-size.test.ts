/**
 * Unit tests for the pre-download size probe (lib/file-size.ts).
 *
 * Run: node --test src/lib/__tests__/file-size.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { probeFileSize, sizeFromHeaders } from '../file-size.ts';

test('a host range answer carries the total in content-range', () => {
  // The host's /file endpoint answers a `bytes=0-0` request with 206 + this.
  assert.equal(sizeFromHeaders({ contentRange: 'bytes 0-0/12345', contentLength: '1', status: 206 }), 12345);
  // A resume the host cannot satisfy says so as `bytes */12345` (416).
  assert.equal(sizeFromHeaders({ contentRange: 'bytes */900000', status: 416 }), 900000);
  // Whitespace and case are not part of the contract.
  assert.equal(sizeFromHeaders({ contentRange: ' Bytes 0-0/42 ', status: 206 }), 42);
});

test('a plain 200 falls back to content-length, a 206 never guesses', () => {
  assert.equal(sizeFromHeaders({ contentLength: '820000', status: 200 }), 820000);
  assert.equal(sizeFromHeaders({ contentLength: '820000' }), 820000);
  // A 206 without a parsable total knows nothing: 1 is the slice, not the file.
  assert.equal(sizeFromHeaders({ contentLength: '1', status: 206 }), undefined);
  assert.equal(sizeFromHeaders({ contentRange: 'bytes 0-0/*', status: 206 }), undefined);
});

test('a missing, zero or broken size is unknown, never zero', () => {
  assert.equal(sizeFromHeaders({}), undefined);
  assert.equal(sizeFromHeaders({ contentLength: null, contentRange: null }), undefined);
  assert.equal(sizeFromHeaders({ contentLength: '0' }), undefined);
  assert.equal(sizeFromHeaders({ contentLength: '-5' }), undefined);
  assert.equal(sizeFromHeaders({ contentLength: 'garbage' }), undefined);
  assert.equal(sizeFromHeaders({ contentRange: 'bytes 0-0/0' }), undefined);
});

test('probeFileSize refuses an empty URL without touching the network', async () => {
  assert.equal(await probeFileSize({ url: '   ' }), undefined);
});
