/**
 * crypto.ts - 端到端加密用的最小密码学工具（手机侧）。
 *
 * 和插件 `plugin/src/crypto/box.mjs` 是同一套实现（X25519 + XSalsa20-Poly1305 +
 * SHA-512/HMAC/HKDF），两边必须逐字节一致：
 *   - 配对：X25519(临时密钥, 电脑长期身份密钥) → 配对密钥；
 *   - 会话：X25519(临时密钥, 电脑临时密钥) + keyHash 当预共享密钥 → 会话密钥；
 *   - 消息：secretbox，24 字节 nonce = 方向 + 序号。
 *
 * 随机数：React Native 没有 crypto.getRandomValues；Expo 的原生模块把
 * `globalThis.expo.uuidv4()`（Android 上就是 SecureRandom）暴露给 JS，这里拿它
 * 拼出随机字节。没有它（例如纯 Node 测试）就退回 WebCrypto 的 getRandomValues。
 */
import nacl from 'tweetnacl';

type RandomSource = {
  uuidv4?: () => string;
  crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
};

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_LOOKUP = (() => {
  const table = new Int16Array(128);
  table.fill(-1);
  for (let index = 0; index < B64_ALPHABET.length; index += 1) {
    table[B64_ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();

/**
 * 手机上有原生 TextEncoder / TextDecoder（Expo 运行时已安装），它们比手写
 * 逐字节/逐码点拼字符串快一到两个数量级。没有时退回下面的实现，Node 测试
 * 和旧引擎仍按同一套语义工作。
 */
type NativeTextEncoder = { encode(input?: string): Uint8Array };
type NativeTextDecoder = { decode(input?: Uint8Array): string };
let encoderCandidate: NativeTextEncoder | null | undefined;
let decoderCandidate: NativeTextDecoder | null | undefined;

function nativeTextEncoder(): NativeTextEncoder | null {
  if (encoderCandidate === undefined) {
    try {
      const Encoder = (globalThis as unknown as { TextEncoder?: new () => NativeTextEncoder }).TextEncoder;
      encoderCandidate = typeof Encoder === 'function' ? new Encoder() : null;
    } catch {
      encoderCandidate = null;
    }
  }
  return encoderCandidate;
}

function nativeTextDecoder(): NativeTextDecoder | null {
  if (decoderCandidate === undefined) {
    try {
      const Decoder = (globalThis as unknown as { TextDecoder?: new (label?: string) => NativeTextDecoder }).TextDecoder;
      decoderCandidate = typeof Decoder === 'function' ? new Decoder('utf-8') : null;
    } catch {
      decoderCandidate = null;
    }
  }
  return decoderCandidate;
}

function platformRandom(length: number): Uint8Array {
  const globalObject = globalThis as unknown as { expo?: RandomSource; crypto?: RandomSource['crypto'] };
  const out = new Uint8Array(length);
  const webCrypto = globalObject.crypto;
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    webCrypto.getRandomValues(out);
    return out;
  }
  const expo = globalObject.expo;
  if (expo && typeof expo.uuidv4 === 'function') {
    let offset = 0;
    while (offset < length) {
      const uuid = expo.uuidv4();
      // 16 字节里 6 个固定位（版本/变体），剩下 122 位随机，够用。
      const hex = uuid.replace(/-/g, '');
      for (let index = 0; index < 16 && offset < length; index += 1) {
        out[offset] = parseInt(hex.slice(index * 2, index * 2 + 2), 16) & 0xff;
        offset += 1;
      }
    }
    return out;
  }
  throw new Error('没有可用的随机数来源，无法建立加密连接');
}

// tweetnacl 的随机数来源换成上面的实现（只影响 keyPair / nonce 生成）。
nacl.setPRNG((target, length) => {
  const bytes = platformRandom(length);
  for (let index = 0; index < length; index += 1) target[index] = bytes[index];
});

export function randomBytes(length: number): Uint8Array {
  return platformRandom(length);
}

export function b64uEncode(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!;
    const b = index + 1 < bytes.length ? bytes[index + 1] : undefined;
    const c = index + 2 < bytes.length ? bytes[index + 2] : undefined;
    out += B64_ALPHABET[a >> 2];
    out += B64_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) out += B64_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) out += B64_ALPHABET[c! & 63];
  }
  return out;
}

export function b64uDecode(text: string): Uint8Array | null {
  if (typeof text !== 'string') return null;
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 61) end -= 1;
  const out = new Uint8Array((end * 6) >> 3);
  let buffer = 0;
  let bits = 0;
  let position = 0;
  for (let index = 0; index < end; index += 1) {
    const code = text.charCodeAt(index);
    const value = code < 128 ? B64_LOOKUP[code]! : -1;
    if (value < 0) return null;
    buffer = ((buffer << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[position] = (buffer >> bits) & 0xff;
      position += 1;
    }
  }
  return position === out.length ? out : out.subarray(0, position);
}

export function hexEncode(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 1) {
    out += bytes[index]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexDecode(text: string): Uint8Array | null {
  if (typeof text !== 'string' || text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) return null;
  const out = new Uint8Array(text.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

export function utf8(text: string): Uint8Array {
  const encoder = nativeTextEncoder();
  if (encoder !== null) return encoder.encode(text);
  // 不依赖 TextEncoder（Hermes 不保证有）：手写 UTF-8。
  const out: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        index += 1;
      }
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return Uint8Array.from(out);
}

export function utf8Decode(bytes: Uint8Array): string {
  const decoder = nativeTextDecoder();
  if (decoder !== null) return decoder.decode(bytes);
  let out = '';
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index]!;
    if (first < 0x80) {
      out += String.fromCharCode(first);
      index += 1;
    } else if ((first & 0xe0) === 0xc0 && index + 1 < bytes.length) {
      out += String.fromCharCode(((first & 31) << 6) | (bytes[index + 1]! & 63));
      index += 2;
    } else if ((first & 0xf0) === 0xe0 && index + 2 < bytes.length) {
      out += String.fromCharCode(((first & 15) << 12) | ((bytes[index + 1]! & 63) << 6) | (bytes[index + 2]! & 63));
      index += 3;
    } else if ((first & 0xf8) === 0xf0 && index + 3 < bytes.length) {
      let code = ((first & 7) << 18) | ((bytes[index + 1]! & 63) << 12) | ((bytes[index + 2]! & 63) << 6) | (bytes[index + 3]! & 63);
      code -= 0x10000;
      out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 1023));
      index += 4;
    } else {
      out += '\ufffd';
      index += 1;
    }
  }
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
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

export function sha512(bytes: Uint8Array): Uint8Array {
  return nacl.hash(bytes);
}

export function hmacSha512(key: Uint8Array, data: Uint8Array): Uint8Array {
  const block = 128;
  const normalized = key.length > block ? nacl.hash(key) : key;
  const padded = new Uint8Array(block);
  padded.set(normalized);
  const inner = new Uint8Array(block);
  const outer = new Uint8Array(block);
  for (let index = 0; index < block; index += 1) {
    inner[index] = padded[index]! ^ 0x36;
    outer[index] = padded[index]! ^ 0x5c;
  }
  return nacl.hash(concatBytes(outer, nacl.hash(concatBytes(inner, data))));
}

export function hkdf(ikm: Uint8Array, salt: Uint8Array, info: string | Uint8Array, length = 32): Uint8Array {
  const infoBytes = typeof info === 'string' ? utf8(info) : info;
  const prk = hmacSha512(salt.length > 0 ? salt : new Uint8Array(64), ikm);
  const blocks: Uint8Array[] = [];
  let total = 0;
  let previous: Uint8Array = new Uint8Array(0);
  for (let counter = 1; total < length; counter += 1) {
    previous = hmacSha512(prk, concatBytes(previous, infoBytes, Uint8Array.of(counter)));
    blocks.push(previous);
    total += previous.length;
  }
  return concatBytes(...blocks).slice(0, length) as Uint8Array;
}

export function nonceFor(direction: 0 | 1, seq: number): Uint8Array {
  const nonce = new Uint8Array(24);
  nonce[0] = direction & 0xff;
  let value = seq >>> 0;
  for (let index = 0; index < 8; index += 1) {
    nonce[23 - index] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return nonce;
}

export function seal(key: Uint8Array, direction: 0 | 1, seq: number, plaintext: Uint8Array): Uint8Array {
  return nacl.secretbox(plaintext, nonceFor(direction, seq), key);
}

export function open(key: Uint8Array, direction: 0 | 1, seq: number, ciphertext: Uint8Array): Uint8Array | null {
  return nacl.secretbox.open(ciphertext, nonceFor(direction, seq), key);
}

export function sealWithNonce(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Uint8Array {
  return nacl.secretbox(plaintext, nonce, key);
}

export function openWithNonce(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array): Uint8Array | null {
  return nacl.secretbox.open(ciphertext, nonce, key);
}

export function blobNonce(prefix: Uint8Array, counter: number): Uint8Array {
  const nonce = new Uint8Array(24);
  nonce.set(prefix.subarray(0, 16), 0);
  let value = counter >>> 0;
  for (let index = 0; index < 8; index += 1) {
    nonce[23 - index] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return nonce;
}

export function newKeyPair(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const pair = nacl.box.keyPair();
  return { publicKey: pair.publicKey, secretKey: pair.secretKey };
}

export function sharedSecret(theirPublicKey: Uint8Array, mySecretKey: Uint8Array): Uint8Array {
  return nacl.box.before(theirPublicKey, mySecretKey);
}

/** 设备端预共享密钥：SHA-512(token 字符串的 UTF-8 字节)。电脑只存它的十六进制。 */
export function deviceKeyHash(token: string): Uint8Array {
  return sha512(utf8(token));
}

/** 配对时双方展示/核对的 6 位数字。 */
export function verificationCode(phonePublicKey: Uint8Array, hostPublicKey: Uint8Array, requestId: string): string {
  const digest = sha512(concatBytes(phonePublicKey, hostPublicKey, utf8(requestId)));
  const value = (((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) >>> 0) % 1_000_000;
  return String(value).padStart(6, '0');
}
