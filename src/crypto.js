/**
 * Runtime-agnostic crypto helpers.
 *
 * MovieBox signs its mobile API requests with HMAC-MD5. The Web Crypto API
 * does not implement MD5 and node:crypto needs the nodejs_compat flag, so MD5
 * and HMAC-MD5 are implemented here in plain JavaScript. That keeps the Worker
 * free of Node-specific dependencies and behaves identically on Workers,
 * Pages Functions and Node.
 *
 * HMAC-SHA-256 (used to sign proxy URLs) comes from Web Crypto, which exists
 * in every supported runtime.
 */

const encoder = new TextEncoder();

const MD5_SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

// floor(abs(sin(i + 1)) * 2^32) for i = 0..63
const MD5_K = new Int32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

/** Coerce a string / Uint8Array / ArrayBuffer into a Uint8Array. */
export function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return encoder.encode(String(input ?? ''));
}

export function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/** RFC 1321 MD5 digest. Returns the raw 16-byte digest. */
export function md5Bytes(input) {
  const message = toBytes(input);
  const msgLen = message.length;

  // message + 0x80 + zero padding + 8-byte little-endian bit length
  const paddedLen = (Math.floor((msgLen + 8) / 64) + 1) * 64;
  const buffer = new Uint8Array(paddedLen);
  buffer.set(message);
  buffer[msgLen] = 0x80;

  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLen - 8, (msgLen << 3) >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(msgLen / 0x20000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const words = new Int32Array(16);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      words[i] = view.getInt32(offset + i * 4, true);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i += 1) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }

      f = (f + a + MD5_K[i] + words[g]) | 0;
      a = d;
      d = c;
      c = b;
      const shift = MD5_SHIFT[i];
      b = (b + ((f << shift) | (f >>> (32 - shift)))) | 0;
    }

    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }

  const digest = new Uint8Array(16);
  const out = new DataView(digest.buffer);
  out.setInt32(0, a0, true);
  out.setInt32(4, b0, true);
  out.setInt32(8, c0, true);
  out.setInt32(12, d0, true);
  return digest;
}

export function md5Hex(input) {
  return bytesToHex(md5Bytes(input));
}

/** RFC 2104 HMAC-MD5. Returns the raw 16-byte MAC. */
export function hmacMd5Bytes(key, message) {
  const blockSize = 64;
  let normalizedKey = toBytes(key);
  if (normalizedKey.length > blockSize) {
    normalizedKey = md5Bytes(normalizedKey);
  }

  const paddedKey = new Uint8Array(blockSize);
  paddedKey.set(normalizedKey);

  const innerPad = new Uint8Array(blockSize);
  const outerPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    innerPad[i] = paddedKey[i] ^ 0x36;
    outerPad[i] = paddedKey[i] ^ 0x5c;
  }

  const inner = md5Bytes(concatBytes(innerPad, toBytes(message)));
  return md5Bytes(concatBytes(outerPad, inner));
}

/** Base64 (standard or URL-safe, padding optional) -> bytes. */
export function base64ToBytes(value) {
  const normalized = String(value ?? '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/\s+/g, '');
  if (!normalized) return new Uint8Array(0);
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToUtf8(value) {
  return new TextDecoder().decode(base64ToBytes(value));
}

/** Cryptographically strong random hex string (2 chars per byte). */
export function randomHex(byteLength = 16) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

// --- HMAC-SHA-256 (Web Crypto) ----------------------------------------------

/** Hex-encoded HMAC-SHA-256, truncated to `length` hex characters. */
export async function hmacSha256Hex(secret, message, length = 32) {
  // Keep crypto work request-local: an unresolved Promise must not be shared
  // between independent Worker requests.
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(String(message)));
  return bytesToHex(new Uint8Array(signature)).slice(0, length);
}

/** Constant-time comparison of two hex strings. */
export function timingSafeEqualHex(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left.length !== right.length || left.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}
