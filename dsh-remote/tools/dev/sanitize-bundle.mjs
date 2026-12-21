#!/usr/bin/env node
/**
 * Remove the builder's absolute temp paths from a Hermes bundle.
 *
 * `expo export` compiles the JS bundle in a temp directory and Hermes records
 * that file name in the bytecode (it is what a JS stack trace shows). On a
 * Windows machine the temp dir starts with `C:\Users\<name>\...`, so a bundle
 * built here leaks the builder's account name into every APK — including one
 * handed to somebody else.
 *
 * The path is a plain string in the Hermes string table, so it can be replaced
 * in place as long as the replacement is exactly as long and pure ASCII: every
 * other offset in the file stays where it was. Anything else is refused.
 *
 * Usage: node tools/dev/sanitize-bundle.mjs --bundle app/dist/_expo/.../entry-*.hbc [--dry]
 */
import { readFileSync, writeFileSync } from 'node:fs';

const PATH_PATTERN = /[A-Za-z]:\\Users\\[^\\\0]+\\[^\0]*?expo-bundler-[0-9a-f.-]+\\index\.js/g;
const NEUTRAL_HEAD = 'C:\\dsh-remote-bundle\\';
const NEUTRAL_TAIL = 'index.js';

/** Same length, same character set class: only the text of the path changes. */
function neutralPath(length) {
  const filler = length - NEUTRAL_HEAD.length - NEUTRAL_TAIL.length - 1;
  if (filler < 1) return NEUTRAL_HEAD + NEUTRAL_TAIL.slice(0, Math.max(0, length - NEUTRAL_HEAD.length));
  return NEUTRAL_HEAD + 'b'.repeat(filler) + '\\' + NEUTRAL_TAIL;
}

function sanitize(buffer) {
  // latin1 maps one byte to one character, so string indices are byte offsets and
  // the round trip is lossless.
  const text = buffer.toString('latin1');
  const found = text.match(PATH_PATTERN) ?? [];
  if (found.length === 0) return { buffer, found };
  let next = text;
  for (const original of found) {
    const replacement = neutralPath(original.length);
    if (replacement.length !== original.length) throw new Error('replacement length mismatch for ' + original);
    if (!/^[\x20-\x7e]+$/.test(replacement)) throw new Error('replacement is not plain ASCII');
    // Only the first occurrence: the same path appears once per compiled chunk.
    next = next.replace(original, replacement);
  }
  return { buffer: Buffer.from(next, 'latin1'), found };
}

function main() {
  const args = process.argv.slice(2);
  const index = args.indexOf('--bundle');
  if (index === -1 || args[index + 1] === undefined) {
    process.stderr.write('usage: node tools/dev/sanitize-bundle.mjs --bundle <entry-*.hbc> [--dry]\n');
    process.exitCode = 2;
    return;
  }
  const path = args[index + 1];
  const dry = args.includes('--dry');
  const before = readFileSync(path);
  const { buffer, found } = sanitize(before);
  if (found.length === 0) {
    process.stdout.write('sanitize: no build paths found in ' + path + '\n');
    return;
  }
  if (buffer.length !== before.length) throw new Error('bundle length changed');
  if (dry) {
    process.stdout.write('sanitize: would replace ' + found.length + ' path(s):\n' + found.map((p) => '  ' + p).join('\n') + '\n');
    return;
  }
  writeFileSync(path, buffer);
  process.stdout.write('sanitize: replaced ' + found.length + ' path(s), ' + before.length + ' bytes unchanged\n');
}

main();
