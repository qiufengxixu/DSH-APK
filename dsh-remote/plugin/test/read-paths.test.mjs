/**
 * config.allowReadPaths: a phone may download from the session's working
 * directory plus the directories the host operator whitelisted.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { DshBridge } from "../src/dsh/bridge.mjs";
import { normalizeConfig } from "../src/state/config.mjs";

/** Three sibling roots: the session cwd, a whitelisted root, a forbidden one. */
async function sandbox() {
  const base = await mkdtemp(join(tmpdir(), "dsh-read-roots-"));
  const cwd = join(base, "workspace");
  const allowed = join(base, "exports");
  const denied = join(base, "private");
  for (const dir of [cwd, allowed, denied]) await mkdir(dir, { recursive: true });
  await writeFile(join(cwd, "in-cwd.txt"), "cwd");
  await writeFile(join(allowed, "allowed.bin"), Buffer.alloc(2048, 7));
  await writeFile(join(denied, "secret.txt"), "secret");
  return { base, cwd, allowed, denied, async close() { await rm(base, { recursive: true, force: true }); } };
}

function bridgeFor(cwd, readRoots) {
  const b = new DshBridge({ get: () => undefined }, { readRoots });
  b.controller = { list: async () => ({ items: [{ sessionId: "s", cwd }] }) };
  return b;
}

test("a whitelisted directory outside the session cwd can be downloaded", async () => {
  const box = await sandbox();
  try {
    const b = bridgeFor(box.cwd, [box.allowed]);
    const file = await b.openFileStream("s", join(box.allowed, "allowed.bin"));
    assert.equal(file.size, 2048);
    assert.equal(file.path.toLowerCase(), resolve(join(box.allowed, "allowed.bin")).toLowerCase());
    const chunks = [];
    for await (const chunk of file.stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).length, 2048);
  } finally {
    await box.close();
  }
});

test("a directory that was not whitelisted stays forbidden", async () => {
  const box = await sandbox();
  try {
    const b = bridgeFor(box.cwd, [box.allowed]);
    await assert.rejects(b.openFileStream("s", join(box.denied, "secret.txt")), { code: "forbidden" });
    // A sibling whose name merely starts like the whitelisted root must not pass.
    const sneaky = box.allowed + "-evil";
    await mkdir(sneaky, { recursive: true });
    await writeFile(join(sneaky, "x.txt"), "x");
    await assert.rejects(b.openFileStream("s", join(sneaky, "x.txt")), { code: "forbidden" });
  } finally {
    await box.close();
  }
});

test("without allowReadPaths only the session cwd works, exactly as before", async () => {
  const box = await sandbox();
  try {
    const b = bridgeFor(box.cwd, []);
    const inside = await b.openFileStream("s", "in-cwd.txt");
    assert.equal(inside.size, 3);
    await assert.rejects(b.openFileStream("s", join(box.allowed, "allowed.bin")), { code: "forbidden" });
  } finally {
    await box.close();
  }
});

test("a relative path still resolves against the session cwd", async () => {
  const box = await sandbox();
  try {
    const b = bridgeFor(box.cwd, [box.allowed]);
    const file = await b.openFileStream("s", "./in-cwd.txt");
    assert.equal(file.size, 3);
  } finally {
    await box.close();
  }
});

test("readFile is gated by the same roots, before DSH is asked", async () => {
  const box = await sandbox();
  try {
    const calls = [];
    const files = {
      stat: async () => ({ bytes: 3 }),
      readBytes: async (_scope, path) => { calls.push(path); return { data: new Uint8Array([1, 2, 3]), path }; },
      read: async (_scope, path) => { calls.push(path); return { text: "x", eof: true }; },
    };
    const b = new DshBridge({ get: (key) => (key === "workspaceFiles" ? files : undefined) }, { readRoots: [box.allowed] });
    b.controller = { list: async () => ({ items: [{ sessionId: "s", cwd: box.cwd }] }) };

    // Inside the cwd: unchanged.
    assert.equal((await b.readFile("s", "in-cwd.txt", "bytes")).data.length, 3);
    // Inside a whitelisted root: allowed.
    assert.equal((await b.readFile("s", join(box.allowed, "allowed.bin"), "bytes")).data.length, 3);
    // Anywhere else is refused without ever reaching DSH's file service.
    const before = calls.length;
    await assert.rejects(b.readFile("s", join(box.denied, "secret.txt"), "bytes"), { code: "forbidden" });
    await assert.rejects(b.readFile("s", "C:\\Windows\\win.ini", "text"), { code: "forbidden" });
    assert.equal(calls.length, before, "the forbidden paths never reached workspaceFiles");
  } finally {
    await box.close();
  }
});

test("config.allowReadPaths is normalized and validated", () => {
  const config = normalizeConfig({ allowReadPaths: ["  D:\\AI项目  ", "D:\\AI项目", "", "E:\\out"] });
  assert.deepEqual(config.allowReadPaths, [resolve("D:\\AI项目"), resolve("E:\\out")]);
  assert.deepEqual(normalizeConfig(undefined).allowReadPaths, []);
  assert.deepEqual(normalizeConfig({ allowReadPaths: false }).allowReadPaths, []);
  assert.throws(() => normalizeConfig({ allowReadPaths: ["relative\\dir"] }), /allowReadPaths/);
});
