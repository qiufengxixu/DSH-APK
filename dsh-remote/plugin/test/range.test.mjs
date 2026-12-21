/**
 * `Range: bytes=…` parsing for resumable downloads.
 *
 * Run: node test/range.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { parseByteRange } from "../src/net/range.mjs";

test("no header means the whole file", () => {
  assert.equal(parseByteRange(undefined, 1000), undefined);
  assert.equal(parseByteRange(null, 1000), undefined);
  assert.equal(parseByteRange("", 1000), undefined);
  assert.equal(parseByteRange("   ", 1000), undefined);
});

test("an open-ended range starts at the offset and runs to the end", () => {
  assert.deepEqual(parseByteRange("bytes=100-", 1000), { start: 100, end: 999 });
  assert.deepEqual(parseByteRange("bytes=0-", 1000), { start: 0, end: 999 });
  assert.deepEqual(parseByteRange("BYTES=999-", 1000), { start: 999, end: 999 });
});

test("a closed range is clipped to the file size", () => {
  assert.deepEqual(parseByteRange("bytes=100-199", 1000), { start: 100, end: 199 });
  assert.deepEqual(parseByteRange("bytes=100-99999", 1000), { start: 100, end: 999 });
});

test("a suffix range returns the tail", () => {
  assert.deepEqual(parseByteRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-5000", 1000), { start: 0, end: 999 });
});

test("unsatisfiable and malformed headers are refused, not silently served whole", () => {
  // Resuming past the end would otherwise restart a finished transfer.
  assert.equal(parseByteRange("bytes=1000-", 1000), "invalid");
  assert.equal(parseByteRange("bytes=5000-6000", 1000), "invalid");
  assert.equal(parseByteRange("bytes=500-100", 1000), "invalid");
  assert.equal(parseByteRange("bytes=-0", 1000), "invalid");
  assert.equal(parseByteRange("bytes=-", 1000), "invalid");
  assert.equal(parseByteRange("bytes=0-10,20-30", 1000), "invalid");
  assert.equal(parseByteRange("items=0-10", 1000), "invalid");
  assert.equal(parseByteRange("garbage", 1000), "invalid");
  // An empty file cannot satisfy any range.
  assert.equal(parseByteRange("bytes=0-", 0), "invalid");
});
