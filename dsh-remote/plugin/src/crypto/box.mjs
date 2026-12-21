/**
 * box.mjs - 端到端加密用的最小密码学工具（插件侧）。
 *
 * 算法：X25519（nacl.box）+ XSalsa20-Poly1305（nacl.secretbox）+ SHA-512 / HMAC-SHA-512
 * （HKDF）。手机端 `app/src/lib/crypto.ts` 是同一套实现，两边必须保持一致。
 *
 * 为什么用 tweetnacl 而不是 node:crypto：手机（Hermes）没有 Node 的 crypto，
 * 两边共用同一份纯 JS 实现，避免「Node 能解、手机解不了」的算法差异。
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import nacl from "../../vendor/tweetnacl/nacl.cjs";

// tweetnacl 的随机数来源：Node 的 CSPRNG。
nacl.setPRNG((target, length) => {
  const bytes = nodeRandomBytes(length);
  for (let index = 0; index < length; index += 1) target[index] = bytes[index];
});

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** URL-safe base64 without padding. */
export function b64uEncode(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let index = 0; index < input.length; index += 3) {
    const a = input[index];
    const b = index + 1 < input.length ? input[index + 1] : undefined;
    const c = index + 2 < input.length ? input[index + 2] : undefined;
    out += B64_ALPHABET[a >> 2];
    out += B64_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) out += B64_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) out += B64_ALPHABET[c & 63];
  }
  return out;
}

/** Inverse of b64uEncode; returns null on malformed input. */
export function b64uDecode(text) {
  if (typeof text !== "string") return null;
  const clean = text.replace(/=+$/, "");
  if (!/^[A-Za-z0-9_-]*$/.test(clean)) return null;
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    const value = B64_ALPHABET.indexOf(char);
    if (value === -1) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

export function hexEncode(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function hexDecode(text) {
  if (typeof text !== "string" || text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) return null;
  const out = new Uint8Array(text.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

export function utf8(text) {
  return new TextEncoder().encode(text);
}

export function concatBytes(...parts) {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** SHA-512 (64 bytes). */
export function sha512(bytes) {
  return nacl.hash(bytes);
}

/**
 * HMAC-SHA-512 built on nacl.hash (tweetnacl only exposes the plain hash).
 * @param {Uint8Array} key
 * @param {Uint8Array} data
 */
export function hmacSha512(key, data) {
  const block = 128;
  const normalized = key.length > block ? nacl.hash(key) : key;
  const padded = new Uint8Array(block);
  padded.set(normalized);
  const inner = new Uint8Array(block);
  const outer = new Uint8Array(block);
  for (let index = 0; index < block; index += 1) {
    inner[index] = padded[index] ^ 0x36;
    outer[index] = padded[index] ^ 0x5c;
  }
  return nacl.hash(concatBytes(outer, nacl.hash(concatBytes(inner, data))));
}

/**
 * HKDF with SHA-512 (RFC 5869).
 * @param {Uint8Array} ikm
 * @param {Uint8Array} salt
 * @param {string|Uint8Array} info
 * @param {number} [length]
 */
export function hkdf(ikm, salt, info, length = 32) {
  const infoBytes = typeof info === "string" ? utf8(info) : info;
  const prk = hmacSha512(salt && salt.length > 0 ? salt : new Uint8Array(64), ikm);
  const blocks = [];
  let previous = new Uint8Array(0);
  for (let counter = 1; blocks.reduce((sum, item) => sum + item.length, 0) < length; counter += 1) {
    previous = hmacSha512(prk, concatBytes(previous, infoBytes, Uint8Array.of(counter)));
    blocks.push(previous);
  }
  return concatBytes(...blocks).slice(0, length);
}

/**
 * 24-byte nonce: direction byte + 64-bit big-endian counter (last 8 bytes).
 * @param {0|1} direction 0 = phone→host, 1 = host→phone
 * @param {number} seq
 */
export function nonceFor(direction, seq) {
  const nonce = new Uint8Array(24);
  nonce[0] = direction & 0xff;
  let value = seq >>> 0;
  for (let index = 0; index < 8; index += 1) {
    nonce[23 - index] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return nonce;
}

/** Encrypt one message with secretbox; returns the ciphertext bytes. */
export function seal(key, direction, seq, plaintext) {
  return nacl.secretbox(plaintext, nonceFor(direction, seq), key);
}

/** Decrypt one message; null when the tag does not verify. */
export function open(key, direction, seq, ciphertext) {
  return nacl.secretbox.open(ciphertext, nonceFor(direction, seq), key);
}

/** Encrypt with an explicit 24-byte nonce. */
export function sealWithNonce(key, nonce, plaintext) {
  return nacl.secretbox(plaintext, nonce, key);
}

/** Decrypt with an explicit 24-byte nonce. */
export function openWithNonce(key, nonce, ciphertext) {
  return nacl.secretbox.open(ciphertext, nonce, key);
}

/**
 * Nonce for one encrypted binary frame: 16-byte per-response random prefix
 * followed by the 64-bit big-endian frame counter.
 * @param {Uint8Array} prefix
 * @param {number} counter
 */
export function blobNonce(prefix, counter) {
  const nonce = new Uint8Array(24);
  nonce.set(prefix.subarray(0, 16), 0);
  let value = counter >>> 0;
  for (let index = 0; index < 8; index += 1) {
    nonce[23 - index] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return nonce;
}

export function randomBytes(length) {
  return new Uint8Array(nodeRandomBytes(length));
}

export function newKeyPair() {
  return nacl.box.keyPair();
}

export function sharedSecret(theirPublicKey, mySecretKey) {
  return nacl.box.before(theirPublicKey, mySecretKey);
}

export function keyPairFromSecretKey(secretKey) {
  return nacl.box.keyPair.fromSecretKey(secretKey);
}

export { nacl };
