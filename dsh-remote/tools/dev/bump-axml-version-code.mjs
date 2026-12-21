/**
 * bump-axml-version-code.mjs - rewrite android:versionCode inside a binary
 * AndroidManifest.xml (AXML).
 *
 * Why this exists: the release shell we patch was built from the author's
 * 0.1.24 APK, so `android:versionCode` has stayed 24 while the Expo config's
 * versionCode climbed 178, 179, … Android only reads the manifest, so every
 * release looked like a "same version reinstall" — some ROMs refuse that
 * outright, and anything with a higher code would be blocked as a downgrade.
 *
 * versionCode is a plain INT attribute (Res_value: [size=8][res0=0][type=0x10]
 * [data]), so the value can be replaced in place: no offsets move, no other
 * entry in the archive changes, and `patch-apk.ps1` re-signs afterwards anyway.
 *
 * Usage: node bump-axml-version-code.mjs <in.xml> <out.xml> <newVersionCode>
 * Prints: `versionCode: 24 -> 180`
 */
import { readFileSync, writeFileSync } from 'node:fs';

const RES_STRING_POOL_TYPE = 0x0001;
const STRING_POOL_UTF8_FLAG = 0x100;
const VALUE_TYPE_INT_DEC = 0x10;

function fail(message) {
  console.error('bump-axml-version-code: ' + message);
  process.exit(1);
}

/** Reads one string out of the pool (both UTF-8 and UTF-16 pools occur). */
function readPoolString(xml, poolBase, stringsStart, offsets, index) {
  const start = poolBase + stringsStart + offsets[index];
  if (offsets.utf8) {
    let pos = start;
    let first = xml[pos];
    pos += 1;
    if (first & 0x80) pos += 1;
    let length = xml[pos];
    pos += 1;
    if (length & 0x80) {
      length = ((length & 0x7f) << 8) | xml[pos];
      pos += 1;
    }
    return xml.subarray(pos, pos + length).toString('utf8');
  }
  let pos = start;
  let length = xml.readUInt16LE(pos);
  pos += 2;
  if (length & 0x8000) {
    length = ((length & 0x7fff) << 16) | xml.readUInt16LE(pos);
    pos += 2;
  }
  return xml.subarray(pos, pos + length * 2).toString('utf16le');
}

/** index of "versionCode" in the manifest's string pool. */
function versionCodeNameIndex(xml) {
  if (xml.length < 32) fail('file is too small to be an AXML manifest');
  if (xml.readUInt16LE(8) !== RES_STRING_POOL_TYPE) {
    fail('string pool is not at offset 8 (unexpected AXML layout)');
  }
  const headerSize = xml.readUInt16LE(10);
  const count = xml.readUInt32LE(16);
  const flags = xml.readUInt32LE(24);
  const stringsStart = xml.readUInt32LE(28);
  const poolBase = 8;
  const offsets = [];
  for (let index = 0; index < count; index += 1) {
    offsets.push(xml.readUInt32LE(poolBase + headerSize + index * 4));
  }
  offsets.utf8 = (flags & STRING_POOL_UTF8_FLAG) !== 0;
  for (let index = 0; index < count; index += 1) {
    if (readPoolString(xml, poolBase, stringsStart, offsets, index) === 'versionCode') return index;
  }
  return -1;
}

const [inPath, outPath, rawCode] = process.argv.slice(2);
if (!inPath || !outPath || rawCode === undefined) {
  fail('usage: node bump-axml-version-code.mjs <in.xml> <out.xml> <newVersionCode>');
}
const newCode = Number(rawCode);
if (!Number.isInteger(newCode) || newCode <= 0 || newCode > 2_100_000_000) {
  fail('versionCode must be a positive integer, got ' + rawCode);
}

const xml = Buffer.from(readFileSync(inPath));
const nameIndex = versionCodeNameIndex(xml);
if (nameIndex < 0) fail('"versionCode" not found in the string pool');

// Attribute record layout (ResXMLTree_attribute):
//   [ns:u32][name:u32][rawValue:u32=0xFFFFFFFF][size:u16=8][res0:u8=0][type:u8=0x10][data:u32]
// The namespace is the android: URI's pool index (not 0xFFFFFFFF), so the
// match starts at the name field; that keeps it unique to versionCode.
const needle = Buffer.alloc(12);
needle.writeUInt32LE(nameIndex, 0);
needle.writeUInt32LE(0xffffffff, 4);
needle[8] = 0x08;
needle[9] = 0x00;
needle[10] = 0x00;
needle[11] = VALUE_TYPE_INT_DEC;

const hits = [];
for (let index = 0; index <= xml.length - needle.length; index += 1) {
  if (xml.compare(needle, 0, needle.length, index, index + needle.length) === 0) {
    hits.push(index);
    index += needle.length - 1;
  }
}
if (hits.length !== 1) fail('expected exactly one versionCode attribute, found ' + hits.length);

const valueOffset = hits[0] + 12;
const oldCode = xml.readUInt32LE(valueOffset);
if (newCode <= oldCode) {
  fail(`new versionCode ${newCode} must be greater than the current ${oldCode} (Android refuses downgrades)`);
}
xml.writeUInt32LE(newCode, valueOffset);
writeFileSync(outPath, xml);
console.log(`versionCode: ${oldCode} -> ${newCode}`);
