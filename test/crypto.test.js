import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { base64ToBytes, bytesToBase64, bytesToHex, hmacMd5Bytes, hmacSha256Hex, md5Hex } from '../src/crypto.js';
import { buildCanonicalString, generateXClientToken, generateXTrSignature, getSecretBytes } from '../src/moviebox.js';

test('MD5 and HMAC-MD5 match Node crypto across padding boundaries and Unicode', () => {
  const inputs = ['', 'hello', 'شکریہ 🌍', ...[55, 56, 63, 64, 65, 1000, 102400].map((n) => 'x'.repeat(n))];
  for (const input of inputs) {
    assert.equal(md5Hex(input), createHash('md5').update(input).digest('hex'));
    for (const key of ['', 'short key', 'k'.repeat(64), 'k'.repeat(65), 'k'.repeat(200)]) {
      assert.equal(bytesToHex(hmacMd5Bytes(key, input)), createHmac('md5', key).update(input).digest('hex'));
    }
  }
});

test('base64 handles standard and URL-safe inputs', () => {
  for (const input of ['', 'a', 'hello', 'پاکستان 🌍']) {
    const bytes = new TextEncoder().encode(input);
    const encoded = Buffer.from(input).toString('base64');
    assert.equal(bytesToBase64(bytes), encoded);
    assert.deepEqual(base64ToBytes(encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')), bytes);
  }
});

test('proxy signing uses HMAC-SHA256', async () => {
  assert.equal(await hmacSha256Hex('secret', 'message'), createHmac('sha256', 'secret').update('message').digest('hex').slice(0, 32));
});

test('MovieBox signing preserves the original canonical request', () => {
  const timestamp = 1700000000123;
  const url = 'https://api3.aoneroom.com/path?z=three&a=1%202&b=%2F';
  const body = JSON.stringify({ keyword: 'آزمائش', page: 1 });
  const canonical = buildCanonicalString('POST', 'application/json', 'application/json', url, body, timestamp);
  const expected = [
    'POST', 'application/json', 'application/json', String(Buffer.byteLength(body)), String(timestamp),
    createHash('md5').update(body).digest('hex'), '/path?a=1%202&b=%2F&z=three',
  ].join('\n');
  assert.equal(canonical, expected);
  const mac = createHmac('md5', getSecretBytes()).update(expected).digest('base64');
  assert.equal(generateXTrSignature('POST', 'application/json', 'application/json', url, body, timestamp), `${timestamp}|2|${mac}`);
  assert.equal(generateXClientToken(timestamp), `${timestamp},${createHash('md5').update(String(timestamp).split('').reverse().join('')).digest('hex')}`);
});
