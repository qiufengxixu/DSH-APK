/**
 * Resumable downloads: GET /v1/sessions/:id/file must honour `Range`.
 *
 * A relayed link (300 ms RTT) loses big transfers often enough that restarting a
 * 75 MB file from zero is unusable; the client sends `Range: bytes=N-` and the
 * host answers 206 with just the missing tail.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startHarness, pairDevice } from "./helpers/harness.mjs";

async function withStream(body) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-range-"));
  const file = join(dir, "payload.bin");
  const bytes = Buffer.alloc(1000);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;
  await writeFile(file, bytes);
  const harness = await startHarness();
  // Serve the temp file through the streaming branch the plugin uses for big
  // artefacts (DSH's own reader refuses those).
  harness.bridge.readFile = async () => ({ stream: createReadStream(file), size: bytes.length, path: file });
  try {
    const paired = await pairDevice(harness);
    return await body({ harness, paired, bytes });
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const url = "/v1/sessions/session-1/file?path=payload.bin";

test("a plain request advertises range support", async () => {
  await withStream(async ({ harness, paired, bytes }) => {
    const response = await fetch(harness.baseUrl + url, { headers: { Authorization: "Bearer " + paired.token } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("accept-ranges"), "bytes");
    assert.equal(response.headers.get("content-length"), String(bytes.length));
    assert.equal((await response.arrayBuffer()).byteLength, bytes.length);
  });
});

test("Range: bytes=N- answers 206 with just the missing tail", async () => {
  await withStream(async ({ harness, paired, bytes }) => {
    const response = await fetch(harness.baseUrl + url, {
      headers: { Authorization: "Bearer " + paired.token, Range: "bytes=400-" },
    });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), "bytes 400-999/1000");
    assert.equal(response.headers.get("content-length"), "600");
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(body.length, 600);
    // The resumed bytes continue exactly where the first half stopped.
    assert.deepEqual(body, bytes.subarray(400));
  });
});

test("a closed range is served exactly", async () => {
  await withStream(async ({ harness, paired, bytes }) => {
    const response = await fetch(harness.baseUrl + url, {
      headers: { Authorization: "Bearer " + paired.token, Range: "bytes=10-19" },
    });
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(10, 20));
  });
});

test("a resume past the end is 416, never a silent full body", async () => {
  await withStream(async ({ harness, paired }) => {
    for (const header of ["bytes=1000-", "bytes=5000-6000", "bytes=9-1", "items=0-5"]) {
      const response = await fetch(harness.baseUrl + url, {
        headers: { Authorization: "Bearer " + paired.token, Range: header },
      });
      assert.equal(response.status, 416, header);
      assert.equal(response.headers.get("content-range"), "bytes */1000", header);
      await response.arrayBuffer();
    }
  });
});
