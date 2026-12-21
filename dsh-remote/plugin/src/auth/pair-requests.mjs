/**
 * pair-requests.mjs - 配对请求（电脑端二次确认）。
 *
 * 手机扫码/输码后不再直接拿到 token：先在电脑上生成一条请求（手机的公钥 +
 * 设备名 + 来源 IP + 6 位核对码），配对码校验通过后请求进入「待确认」，
 * 用户在电脑上点「允许」才发 token；「拒绝」或超时就作废。
 *
 * 请求本身和它的响应都用配对密钥加密（X25519 + XSalsa20-Poly1305）：
 *   - 手机在 /v1/pair/start 里带上临时公钥；
 *   - 电脑用自己的长期身份密钥算出共享密钥；
 *   - 配对码和 token 都不以明文出现在网络上。
 */
import { createHash, randomBytes } from "node:crypto";
import { ApiError, apiError } from "../net/errors.mjs";
import {
  b64uDecode,
  b64uEncode,
  concatBytes,
  hkdf,
  open,
  seal,
  sharedSecret,
  utf8
} from "../crypto/box.mjs";

/** How long a phone may wait between start and approval. */
export const PAIR_REQUEST_TTL_MS = 120_000;
/** After approval the phone gets this long to pick up its token. */
export const PAIR_APPROVED_GRACE_MS = 60_000;
/** At most this many requests may be open at once (per host). */
export const MAX_PENDING_REQUESTS = 8;

const NAME_MAX = 120;
const PLATFORM_MAX = 60;
const APP_VERSION_MAX = 60;
const DEVICE_ID_MAX = 200;

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

/**
 * 6-digit code both sides compute from (phone public key, host public key, request id).
 * It is what the user compares between the phone and the computer.
 * @param {Uint8Array} phonePublicKey
 * @param {Uint8Array} hostPublicKey
 * @param {string} requestId
 */
export function verificationCode(phonePublicKey, hostPublicKey, requestId) {
  const digest = createHash("sha512")
    .update(Buffer.from(phonePublicKey))
    .update(Buffer.from(hostPublicKey))
    .update(Buffer.from(requestId, "utf8"))
    .digest();
  const value = digest.readUInt32BE(0) % 1_000_000;
  return String(value).padStart(6, "0");
}

export class PairingRequestStore {
  /**
   * @param {{hostKey: {publicKey: Uint8Array, secretKey: Uint8Array},
   *   pairing: import("./pairing.mjs").PairingManager, now?: () => number,
   *   ttlMs?: number, maxPending?: number, logger?: object}} options
   */
  constructor(options) {
    this.hostKey = options.hostKey;
    this.pairing = options.pairing;
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? PAIR_REQUEST_TTL_MS;
    this.maxPending = options.maxPending ?? MAX_PENDING_REQUESTS;
    this.logger = options.logger;
    /** @type {Map<string, object>} */
    this.requests = new Map();
  }

  /** Drop expired requests (approved ones stay a bit longer for token pickup). */
  prune() {
    const now = this.now();
    for (const [id, request] of this.requests) {
      if (now > request.expiresAt) this.requests.delete(id);
    }
  }

  /**
   * Open a pairing request. Returns the public half the phone needs.
   * @param {{pubKey: string, deviceName?: string, platform?: string,
   *   appVersion?: string, deviceId?: string, ip?: string}} input
   */
  start(input) {
    this.prune();
    const phonePublicKey = b64uDecode(input?.pubKey);
    if (phonePublicKey === null || phonePublicKey.length !== 32) {
      throw apiError("invalid-argument", "pubKey must be a 32-byte base64url key");
    }
    const pending = [...this.requests.values()].filter((request) => request.state !== "denied").length;
    if (pending >= this.maxPending) {
      throw new ApiError(429, "rate-limited", "too many pairing requests; confirm or deny the pending ones first");
    }
    const requestId = b64uEncode(new Uint8Array(randomBytes(16)));
    const createdAt = this.now();
    const request = {
      requestId,
      phonePublicKey,
      deviceName: cleanText(input.deviceName, NAME_MAX) || "device",
      platform: cleanText(input.platform, PLATFORM_MAX) || "unknown",
      appVersion: cleanText(input.appVersion, APP_VERSION_MAX) || null,
      requestedDeviceId: cleanText(input.deviceId, DEVICE_ID_MAX) || null,
      ip: typeof input.ip === "string" ? input.ip : "unknown",
      verificationCode: verificationCode(phonePublicKey, this.hostKey.publicKey, requestId),
      state: "unverified",
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      recvSeq: 0,
      sendSeq: 0,
      token: null,
      deviceId: null
    };
    request.pairingKey = hkdf(
      sharedSecret(phonePublicKey, this.hostKey.secretKey),
      utf8("dshremote-pair-v1"),
      "pair|" + requestId,
      32
    );
    this.requests.set(requestId, request);
    return {
      requestId,
      verificationCode: request.verificationCode,
      expiresAt: request.expiresAt,
      hostKey: b64uEncode(this.hostKey.publicKey)
    };
  }

  /** @param {string} requestId */
  get(requestId) {
    if (typeof requestId !== "string") return null;
    const request = this.requests.get(requestId);
    if (request === undefined) return null;
    if (this.now() > request.expiresAt) {
      this.requests.delete(requestId);
      return null;
    }
    return request;
  }

  /**
   * Open one encrypted message from the phone (direction 0, next receive seq).
   * @param {object} request
   * @param {string} data base64url ciphertext
   * @returns {unknown|null}
   */
  openFromPhone(request, data) {
    const bytes = b64uDecode(data);
    if (bytes === null) return null;
    const seq = request.recvSeq + 1;
    const plaintext = open(request.pairingKey, 0, seq, bytes);
    if (plaintext === null) return null;
    request.recvSeq = seq;
    try {
      return JSON.parse(utf8Decode(plaintext));
    } catch {
      return null;
    }
  }

  /**
   * Seal one message to the phone (direction 1, next send seq).
   * @param {object} request
   * @param {unknown} payload
   */
  sealToPhone(request, payload) {
    request.sendSeq += 1;
    const plaintext = utf8(JSON.stringify(payload));
    return { seq: request.sendSeq, data: b64uEncode(seal(request.pairingKey, 1, request.sendSeq, plaintext)) };
  }

  /**
   * Check the pairing code (rate limited by PairingManager) and move the
   * request to 「pending」 so the computer can confirm it.
   * @param {object} request
   * @param {string} code
   */
  verify(request, code) {
    if (request.state !== "unverified") {
      throw apiError("invalid-argument", "pairing request is not waiting for its code");
    }
    const verdict = this.pairing.verify(typeof code === "string" ? code.trim() : "");
    if (!verdict.ok) {
      throw new ApiError(verdict.status, verdict.code, verdict.message, undefined, { retryAfterMs: verdict.retryAfterMs });
    }
    request.state = "pending";
    return request;
  }

  /**
   * Approve a pending request: mint the device token.
   * @param {string} requestId
   * @param {{pair: Function}} devices
   */
  async approve(requestId, devices) {
    const request = this.get(requestId);
    if (request === null) throw apiError("not-found", "pairing request not found or expired");
    if (request.state !== "pending") throw apiError("invalid-argument", "pairing request is not waiting for confirmation");
    const paired = await devices.pair({
      ...(request.requestedDeviceId === null ? {} : { deviceId: request.requestedDeviceId }),
      name: request.deviceName,
      platform: request.platform,
      appVersion: request.appVersion ?? undefined
    });
    request.state = "approved";
    request.token = paired.token;
    request.deviceId = paired.device.deviceId;
    request.expiresAt = this.now() + PAIR_APPROVED_GRACE_MS;
    this.logger?.info?.("dsh-remote: approved pairing for " + request.deviceName + " (" + request.platform + ")");
    return { deviceId: paired.device.deviceId, device: paired.device };
  }

  /** @param {string} requestId */
  deny(requestId) {
    const request = this.get(requestId);
    if (request === null) throw apiError("not-found", "pairing request not found or expired");
    request.state = "denied";
    request.token = null;
    this.logger?.info?.("dsh-remote: denied pairing for " + request.deviceName);
    return request;
  }

  /** Requests the computer should ask about (code verified, waiting for a click). */
  listPending() {
    this.prune();
    return [...this.requests.values()]
      .filter((request) => request.state === "pending")
      .map((request) => ({
        requestId: request.requestId,
        deviceName: request.deviceName,
        platform: request.platform,
        appVersion: request.appVersion,
        ip: request.ip,
        verificationCode: request.verificationCode,
        createdAt: request.createdAt,
        expiresAt: request.expiresAt
      }));
  }
}

function utf8Decode(bytes) {
  return new TextDecoder().decode(bytes);
}
