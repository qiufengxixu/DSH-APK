/**
 * host-key.mjs - 电脑端长期身份密钥（X25519）。
 *
 * 存在数据目录的 host-key.json 里（0600）。公钥写进二维码（k=）、/v1/health、
 * /v1/host 和设置页状态；手机扫码时把它钉住，配对握手用它算共享密钥。
 * 密钥丢了手机就得重新配对（旧配对记录里没有它的哈希，本来也连不上）。
 */
import { readFile } from "node:fs/promises";
import { writeJsonAtomic } from "../state/atomic.mjs";
import { b64uDecode, b64uEncode, newKeyPair } from "./box.mjs";

const FILE_VERSION = 1;

/**
 * @param {string} filePath
 * @returns {Promise<{publicKey: Uint8Array, secretKey: Uint8Array, publicKeyText: string}>}
 */
export async function loadOrCreateHostKey(filePath) {
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8"));
    const publicKey = b64uDecode(raw?.publicKey);
    const secretKey = b64uDecode(raw?.secretKey);
    if (publicKey !== null && secretKey !== null && publicKey.length === 32 && secretKey.length === 32) {
      return { publicKey, secretKey, publicKeyText: raw.publicKey };
    }
  } catch {
    // 没有或者坏了：重新生成。
  }
  const pair = newKeyPair();
  const payload = {
    version: FILE_VERSION,
    publicKey: b64uEncode(pair.publicKey),
    secretKey: b64uEncode(pair.secretKey)
  };
  await writeJsonAtomic(filePath, payload);
  return { publicKey: pair.publicKey, secretKey: pair.secretKey, publicKeyText: payload.publicKey };
}
