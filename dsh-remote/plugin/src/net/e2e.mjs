/**
 * e2e.mjs - 端到端加密会话（手机 ↔ 电脑插件）。
 *
 * 握手：手机带设备 id 和临时公钥 POST /v1/handshake；电脑用该设备配对时存的
 * keyHash（SHA-512(token)）当预共享密钥，和 X25519 共享密钥一起做 HKDF，
 * 得到这一条连接的会话密钥。会话密钥只活在内存里，断线重连重新握手。
 *
 * 消息：XSalsa20-Poly1305（nacl.secretbox），24 字节 nonce = 方向 + 递增序号，
 * 方向 0 = 手机→电脑，方向 1 = 电脑→手机。序号从 1 开始、必须严格递增，
 * 重放/乱序的旧消息会被拒。
 */
import { randomBytes } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { apiError } from "./errors.mjs";
import {
  b64uDecode,
  b64uEncode,
  hexDecode,
  hkdf,
  hmacSha512,
  newKeyPair,
  open,
  seal,
  sharedSecret,
  utf8
} from "../crypto/box.mjs";

export const E2E_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 128;
/**
 * How far behind the highest accepted sequence an out-of-order request may be.
 *
 * The app sends ordinary REST calls and binary image/file reads concurrently.
 * They travel over separate HTTP connections, so a request with a smaller
 * sequence number can reach the host after a larger one. Accepting only
 * strictly increasing seq turned that harmless reordering into a 401, which
 * the app showed as "认证已失效，请重新配对" while the connection was fine.
 *
 * Accepted sequence numbers stay in `recvSeen`, so a replay of any of them is
 * still rejected. Numbers older than this window are rejected as well.
 */
const REORDER_WINDOW = 1024;
/** 明文超过这个大小才压缩（小消息压缩反而变大）。 */
const COMPRESS_MIN_BYTES = 512;

/**
 * 手机在握手时声明支持压缩（caps: ["deflate"]）才会对响应做 deflate。
 * 明文格式：[1 字节标记][内容]（0 = 原样 UTF-8 JSON，1 = raw deflate）。
 * 不支持压缩的旧版 App 收到的仍是原来的纯 JSON，保持兼容。
 */
function encodePlaintext(text, compress) {
  const raw = utf8(text);
  if (!compress) return raw;
  if (raw.length >= COMPRESS_MIN_BYTES) {
    const deflated = deflateRawSync(raw);
    if (deflated.length < raw.length) {
      const out = new Uint8Array(deflated.length + 1);
      out[0] = 1;
      out.set(deflated, 1);
      return out;
    }
  }
  const out = new Uint8Array(raw.length + 1);
  out[0] = 0;
  out.set(raw, 1);
  return out;
}

/** 会话密钥派生：ikm = X25519 共享密钥，salt = keyHash，info = 协议标签 + 设备 id。 */
export function deriveSessionKey(sharedSecretBytes, keyHashHex, deviceId) {
  const salt = hexDecode(keyHashHex);
  if (salt === null) return null;
  return hkdf(sharedSecretBytes, salt, "dshremote-e2e-v1|" + deviceId, 32);
}

export class E2ESessions {
  /**
   * @param {{devices: import("../auth/devices.mjs").DeviceStore, now?: () => number,
   *   ttlMs?: number, logger?: object}} options
   */
  constructor(options) {
    this.devices = options.devices;
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? E2E_SESSION_TTL_MS;
    this.logger = options.logger;
    /** @type {Map<string, object>} */
    this.sessions = new Map();
  }

  prune() {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (now > session.expiresAt) this.sessions.delete(id);
    }
  }

  /**
   * Phone-initiated handshake. Returns null when the device is unknown or has
   * no keyHash and none was supplied. A device paired before encryption
   * existed may pass `keyHash` once (adopted by the server after it proves the
   * token) so the upgrade does not force a re-pair.
   * @param {{deviceId: string, pubKey: string, keyHash?: string, caps?: string[]}} input
   */
  handshake(input) {
    this.prune();
    const deviceId = typeof input?.deviceId === "string" ? input.deviceId.trim() : "";
    const phonePublicKey = b64uDecode(input?.pubKey);
    if (deviceId.length === 0) throw apiError("invalid-argument", "deviceId is required");
    if (phonePublicKey === null || phonePublicKey.length !== 32) {
      throw apiError("invalid-argument", "pubKey must be a 32-byte base64url key");
    }
    const record = this.devices.keyRecord(deviceId);
    if (record === null) return null;
    const keyHash = typeof input?.keyHash === "string" ? input.keyHash : record.keyHash;
    if (typeof keyHash !== "string") return null;
    const ephemeral = newKeyPair();
    const shared = sharedSecret(phonePublicKey, ephemeral.secretKey);
    const key = deriveSessionKey(shared, keyHash, deviceId);
    if (key === null) return null;
    const sessionId = b64uEncode(new Uint8Array(randomBytes(16)));
    const expiresAt = this.now() + this.ttlMs;
    const session = {
      sessionId,
      deviceId,
      key,
      deflate: Array.isArray(input?.caps) && input.caps.includes("deflate"),
      sendSeq: 0,
      recvSeq: 0,
      recvSeen: new Set(),
      expiresAt,
      createdAt: this.now()
    };
    this.sessions.set(sessionId, session);
    if (this.sessions.size > MAX_SESSIONS) {
      // Drop the oldest sessions; the phone simply handshakes again.
      const oldest = [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt);
      for (const stale of oldest.slice(0, this.sessions.size - MAX_SESSIONS)) {
        this.sessions.delete(stale.sessionId);
      }
    }
    const proof = b64uEncode(hmacSha512(key, utf8("host|" + sessionId)).slice(0, 32));
    return { sessionId, pubKey: b64uEncode(ephemeral.publicKey), proof, expiresAt };
  }

  /** @param {string} sessionId */
  get(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return null;
    const session = this.sessions.get(sessionId);
    if (session === undefined) return null;
    if (this.now() > session.expiresAt) {
      this.sessions.delete(sessionId);
      return null;
    }
    return session;
  }

  /**
   * Decrypt one message from the phone. seq is the nonce counter; a bounded
   * out-of-order window is accepted because concurrent requests use separate
   * HTTP connections, but every accepted number is remembered and a replay is
   * still rejected.
   * @param {object} session
   * @param {number} seq
   * @param {string} data base64url ciphertext
   * @returns {Uint8Array|null}
   */
  openFromPhone(session, seq, data) {
    if (!Number.isInteger(seq) || seq <= 0) return null;
    const seen = session.recvSeen ?? (session.recvSeen = new Set());
    const lowest = Math.max(1, session.recvSeq - REORDER_WINDOW + 1);
    if (seq < lowest || seen.has(seq)) return null;
    const bytes = b64uDecode(data);
    if (bytes === null) return null;
    const plaintext = open(session.key, 0, seq, bytes);
    if (plaintext === null) return null;
    seen.add(seq);
    if (seq > session.recvSeq) {
      session.recvSeq = seq;
      const cutoff = Math.max(1, session.recvSeq - REORDER_WINDOW + 1);
      for (const accepted of seen) {
        if (accepted < cutoff) seen.delete(accepted);
      }
    }
    return plaintext;
  }

  /** Seal one JSON payload to the phone; returns `{ s, d }`. */
  sealToPhone(session, payload) {
    session.sendSeq += 1;
    const plaintext = encodePlaintext(JSON.stringify(payload), session.deflate === true);
    return { s: session.sendSeq, d: b64uEncode(seal(session.key, 1, session.sendSeq, plaintext)) };
  }

  /** Seal one SSE event as `{ s, d }` (same counter as REST responses). */
  sealEvent(session, event, data) {
    return this.sealToPhone(session, { event, data });
  }

  /** Per-response key for binary frames: hkdf(sessionKey, salt = 16-byte prefix). */
  blobKey(session, prefix) {
    return hkdf(session.key, prefix, "dshremote-blob-v1", 32);
  }

  /** Forget every session of a device (revoked / renamed / repaired). */
  dropDevice(deviceId) {
    for (const [id, session] of this.sessions) {
      if (session.deviceId === deviceId) this.sessions.delete(id);
    }
  }
}
