/**
 * Test helper: a fake host side of the encrypted channel.
 *
 * Wraps a plain fetch stub (which answers the real `/v1/...` URLs) so that
 * RemoteClient can talk to it through `/v1/handshake` + `/v1/e2e` exactly as it
 * talks to a real plugin 0.3.42+. The inner stub still sees the real URL,
 * method and JSON body.
 */
import { sourceLoader } from './load-source.mjs';
import { deflateSync } from 'fflate';

const crypto = sourceLoader()('crypto');

function jsonResponse(value, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(value) };
}

export function wrapE2E(inner, options = {}) {
  const token = options.token ?? 'device-token';
  const keyHash = crypto.sha512(crypto.utf8(token));
  let session = null;
  return async function fetchImpl(url, init = {}) {
    const text = String(url);
    if (text.endsWith('/v1/handshake')) {
      if (options.legacyMigration === true && init.headers?.Authorization !== 'Bearer ' + token) {
        return {
          ok: false,
          status: 401,
          text: async () => JSON.stringify({ error: { code: 'repair-required', message: 'legacy pairing' } }),
        };
      }
      const body = JSON.parse(init.body);
      const phonePublicKey = crypto.b64uDecode(body.pubKey);
      const ephemeral = crypto.newKeyPair();
      const key = crypto.hkdf(
        crypto.sharedSecret(phonePublicKey, ephemeral.secretKey),
        keyHash,
        'dshremote-e2e-v1|' + body.deviceId,
        32,
      );
      session = { key, send: 0 };
      const proof = crypto.b64uEncode(crypto.hmacSha512(key, crypto.utf8('host|sess-1')).slice(0, 32));
      return jsonResponse({ protocol: 1, sessionId: 'sess-1', pubKey: crypto.b64uEncode(ephemeral.publicKey), proof });
    }
    if (text.endsWith('/v1/e2e')) {
      const seq = Number(init.headers['x-dsh-seq']);
      const opened = crypto.open(session.key, 0, seq, crypto.b64uDecode(init.body));
      if (opened === null) return { ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'unauthorized', message: 'bad request' } }) };
      const envelope = JSON.parse(crypto.utf8Decode(opened));
      const realUrl = text.replace(/\/v1\/e2e$/, envelope.p + (envelope.q ? '?' + envelope.q : ''));
      const response = await inner(realUrl, {
        method: envelope.m,
        headers: { 'content-type': 'application/json' },
        ...(init.signal === undefined ? {} : { signal: init.signal }),
        ...(envelope.b === undefined ? {} : { body: JSON.stringify(envelope.b) }),
      });
      const bodyText = await response.text();
      session.send += 1;
      const raw = crypto.utf8(bodyText || '{}');
      let plaintext = raw;
      if (options.compress === true) {
        if (raw.length >= 512) {
          const deflated = deflateSync(raw);
          plaintext = new Uint8Array(deflated.length + 1);
          plaintext[0] = 1;
          plaintext.set(deflated, 1);
        } else {
          plaintext = new Uint8Array(raw.length + 1);
          plaintext[0] = 0;
          plaintext.set(raw, 1);
        }
      }
      const sealed = crypto.b64uEncode(crypto.seal(session.key, 1, session.send, plaintext));
      return jsonResponse({ s: session.send, d: sealed }, response.status);
    }
    return inner(url, init);
  };
}
