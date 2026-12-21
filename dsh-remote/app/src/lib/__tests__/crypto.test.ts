import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import {
  b64uDecode,
  b64uEncode,
  blobNonce,
  deviceKeyHash,
  hexEncode,
  hkdf,
  hmacSha512,
  newKeyPair,
  open,
  openWithNonce,
  seal,
  sealWithNonce,
  sharedSecret,
  sha512,
  utf8,
  utf8Decode,
  verificationCode,
} from '../crypto.ts';

test('base64url and utf8 round-trip arbitrary bytes and text', () => {
  const bytes = Uint8Array.from({ length: 64 }, (_, index) => (index * 37) & 0xff);
  assert.deepEqual(b64uDecode(b64uEncode(bytes)), bytes);
  for (const text of ['hello', '中文', 'emoji 😀', '']) {
    assert.equal(utf8Decode(utf8(text)), text);
  }
  assert.equal(b64uDecode('not base64!'), null);
});

test('HMAC and HKDF match Node crypto (SHA-512)', () => {
  const key = utf8('device-token-0123456789abcdef');
  const data = utf8('dshremote-e2e-v1|device-1');
  assert.equal(hexEncode(hmacSha512(key, data)), createHmac('sha512', key).update(data).digest('hex'));
  const salt = createHash('sha512').update('salt').digest();
  const expected = new Uint8Array(hkdfSync('sha512', key, salt, 'info', 32));
  assert.deepEqual(hkdf(key, new Uint8Array(salt), 'info', 32), expected);
});

test('the device key hash is SHA-512 of the token string', () => {
  const token = 'a'.repeat(64);
  assert.equal(hexEncode(deviceKeyHash(token)), createHash('sha512').update(token, 'utf8').digest('hex'));
});

test('seal/open round-trip and reject a tampered message or wrong sequence', () => {
  const pair = newKeyPair();
  const other = newKeyPair();
  const shared = sharedSecret(other.publicKey, pair.secretKey);
  assert.deepEqual(shared, sharedSecret(pair.publicKey, other.secretKey));
  const message = utf8('hello encrypted world');
  const sealed = seal(shared, 0, 7, message);
  assert.deepEqual(open(shared, 0, 7, sealed), message);
  assert.equal(open(shared, 0, 8, sealed), null);
  assert.equal(open(shared, 1, 7, sealed), null);
  const tampered = new Uint8Array(sealed);
  tampered[0] = tampered[0]! ^ 0x01;
  assert.equal(open(shared, 0, 7, tampered), null);
});

test('blob frames use the 16-byte prefix and counter nonce', () => {
  const key = new Uint8Array(32).fill(7);
  const prefix = new Uint8Array(16).fill(3);
  const plaintext = utf8('frame');
  const sealed = sealWithNonce(key, blobNonce(prefix, 4), plaintext);
  assert.deepEqual(openWithNonce(key, blobNonce(prefix, 4), sealed), plaintext);
  assert.equal(openWithNonce(key, blobNonce(prefix, 5), sealed), null);
});

test('the 6-digit verification code matches the plugin side', () => {
  const phone = newKeyPair().publicKey;
  const host = newKeyPair().publicKey;
  const requestId = 'request-123';
  const digest = createHash('sha512').update(Buffer.from(phone)).update(Buffer.from(host)).update(Buffer.from(requestId)).digest();
  const expected = String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
  assert.equal(verificationCode(phone, host, requestId), expected);
  assert.match(expected, /^\d{6}$/);
  assert.equal(hexEncode(sha512(utf8('x'))).length, 128);
});
