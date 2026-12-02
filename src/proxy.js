/**
 * Media proxy shared by the Worker and the Node server.
 *
 * Video bodies are streamed, not buffered. The proxy is disabled until either
 * PROXY_SECRET or ALLOWED_PROXY_HOSTS is configured: it must not become a
 * general-purpose public proxy on a new deployment. Signatures permit only
 * URLs issued by this API and expire after six hours. An allowlist alone is
 * an alternative for existing clients that construct their own proxy URLs.
 */

import { MODERN_USER_AGENT, NATIVE_API_BASE, STREAM_REFERER, TIMEOUTS, WEB_DOMAINS, WEB_USER_AGENT } from './constants.js';
import { hmacSha256Hex, timingSafeEqualHex } from './crypto.js';
import { HttpError, corsHeaders, errorResponse, fetchWithTimeout, jsonResponse, readTextWithLimits } from './http.js';

const MAX_URL_LENGTH = 4096;
const MAX_CAPTION_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const SIGNATURE_TTL_SECONDS = 6 * 60 * 60;
const MEDIA_ORIGINS = new Set([...WEB_DOMAINS, NATIVE_API_BASE, STREAM_REFERER].map((value) => new URL(value).origin));

function parseAllowlist(value) {
  if (!value) return null;
  const list = String(value)
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '').replace(/\.+$/, ''))
    .filter(Boolean);
  return list.length ? list : null;
}

function hostMatches(hostname, allowlist) {
  return allowlist.some((entry) => hostname === entry || hostname.endsWith(`.${entry}`));
}

/** Validate a proxy target, including every redirect, before fetching it. */
export function validateProxyTarget(rawUrl, env = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') throw new HttpError(400, 'Missing url');
  if (rawUrl.length > MAX_URL_LENGTH) throw new HttpError(400, 'url is too long');

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'Invalid url');
  }

  if (parsed.protocol !== 'https:') throw new HttpError(400, 'Only https urls can be proxied');
  if (parsed.username || parsed.password) throw new HttpError(400, 'Credentials in url are not allowed');
  if (parsed.port) throw new HttpError(400, 'Only the default https port is allowed');

  // Reject IP literals and local/single-label names. URL normalizes alternate
  // IPv4 spellings (e.g. 127.1 or 0x7f000001) before this check. This does not
  // replace network egress controls or protection against DNS rebinding.
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (
    !hostname.includes('.') ||
    hostname.includes(':') ||
    /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new HttpError(400, 'Refusing to proxy an IP address or local hostname');
  }

  const allowlist = parseAllowlist(env.ALLOWED_PROXY_HOSTS);
  if (allowlist && !hostMatches(hostname, allowlist)) {
    throw new HttpError(403, 'Host is not in ALLOWED_PROXY_HOSTS');
  }
  return parsed;
}

function assertProxyConfigured(env) {
  if (!env.PROXY_SECRET && !parseAllowlist(env.ALLOWED_PROXY_HOSTS)) {
    throw new HttpError(503, 'Proxy disabled: configure PROXY_SECRET or ALLOWED_PROXY_HOSTS');
  }
}

function checkedMediaContext(referer = '', origin = '') {
  if (!referer && !origin) return { referer: '', origin: '' };
  if (typeof referer !== 'string' || typeof origin !== 'string' || !referer || referer.length > 2048 || origin.length > 255 || /[\r\n]/.test(referer + origin)) {
    throw new HttpError(403, 'Invalid media referer');
  }
  let parsed;
  try {
    parsed = new URL(referer);
  } catch {
    throw new HttpError(403, 'Invalid media referer');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !MEDIA_ORIGINS.has(parsed.origin)) {
    throw new HttpError(403, 'Invalid media referer');
  }
  if (origin && origin !== parsed.origin) throw new HttpError(403, 'Invalid media origin');
  return { referer, origin };
}

function signatureMessage(endpoint, targetUrl, expiresAt, { referer = '', origin = '' } = {}) {
  const original = `${endpoint}\n${expiresAt}\n${targetUrl}`;
  // Keep previously issued proxy URLs valid until their normal expiry.
  return referer || origin ? `${original}\n${referer}\n${origin}` : original;
}

/** Build a time-limited proxy URL for a URL returned by the upstream API. */
export async function buildProxyUrl(env, endpoint, targetUrl, mediaHeaders = {}) {
  const params = new URLSearchParams({ url: targetUrl });
  if (env.PROXY_SECRET) {
    let context = { referer: '', origin: '' };
    if (endpoint === '/api/proxy/stream') {
      try {
        context = checkedMediaContext(mediaHeaders.Referer || mediaHeaders.referer || '', mediaHeaders.Origin || mediaHeaders.origin || '');
      } catch {
        // Never sign an untrusted or malformed forwarding header.
      }
    }
    if (context.referer) params.set('ref', context.referer);
    if (context.origin) params.set('origin', context.origin);
    const expiresAt = Math.floor(Date.now() / 1000) + SIGNATURE_TTL_SECONDS;
    const signature = await hmacSha256Hex(env.PROXY_SECRET, signatureMessage(endpoint, targetUrl, expiresAt, context));
    params.set('exp', String(expiresAt));
    params.set('sig', signature);
  }
  return `${endpoint}?${params.toString()}`;
}

async function assertProxySignature(env, endpoint, targetUrl, params) {
  const referer = params.get('ref') || '';
  const origin = params.get('origin') || '';
  if (!env.PROXY_SECRET) {
    if (referer || origin) throw new HttpError(403, 'Media headers require a signed proxy URL');
    return { referer: '', origin: '' };
  }
  const context = checkedMediaContext(referer, origin);
  const expires = params.get('exp') || '';
  const signature = params.get('sig') || '';
  const now = Math.floor(Date.now() / 1000);
  if (!/^\d{1,12}$/.test(expires) || Number(expires) < now || Number(expires) > now + SIGNATURE_TTL_SECONDS + 60) {
    throw new HttpError(403, 'Proxy signature is missing or expired');
  }
  if (!/^[a-f0-9]{32}$/.test(signature)) throw new HttpError(403, 'Invalid proxy signature');
  const expected = await hmacSha256Hex(env.PROXY_SECRET, signatureMessage(endpoint, targetUrl, expires, context));
  if (!timingSafeEqualHex(signature, expected)) throw new HttpError(403, 'Invalid proxy signature');
  return context;
}

/** Do not let an upstream redirect bypass the target checks or allowlist. */
async function fetchProxyTarget(rawUrl, env, options, timeoutMs) {
  let current = rawUrl;
  for (let redirects = 0; ; redirects += 1) {
    const target = validateProxyTarget(current, env);
    const upstream = await fetchWithTimeout(target.toString(), { ...options, redirect: 'manual' }, timeoutMs);
    if (![301, 302, 303, 307, 308].includes(upstream.status)) return upstream;

    const location = upstream.headers.get('location');
    await upstream.body?.cancel().catch(() => {});
    if (!location) throw new HttpError(502, 'Upstream redirect has no location');
    if (redirects >= MAX_REDIRECTS) throw new HttpError(502, 'Too many upstream redirects');
    try {
      current = new URL(location, target).toString();
    } catch {
      throw new HttpError(502, 'Invalid upstream redirect');
    }
  }
}

/** GET /api/proxy/stream?url=... */
export async function proxyStream(request, env = {}) {
  const requestUrl = new URL(request.url);
  const rawUrl = requestUrl.searchParams.get('url');
  assertProxyConfigured(env);
  validateProxyTarget(rawUrl, env);
  const context = await assertProxySignature(env, '/api/proxy/stream', rawUrl, requestUrl.searchParams);

  const isNative = context.referer && new URL(context.referer).origin === NATIVE_API_BASE;
  const headers = new Headers({
    'User-Agent': isNative ? MODERN_USER_AGENT : WEB_USER_AGENT,
    Accept: '*/*',
    Referer: context.referer || STREAM_REFERER,
  });
  if (context.origin) headers.set('Origin', context.origin);
  for (const name of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  const upstream = await fetchProxyTarget(rawUrl, env, {
    method: request.method === 'HEAD' ? 'HEAD' : 'GET',
    headers,
    signal: request.signal,
  }, TIMEOUTS.proxy);

  if (!upstream.ok && upstream.status !== 304) {
    await upstream.body?.cancel().catch(() => {});
    const range = upstream.headers.get('content-range');
    return jsonResponse({ error: `Stream fetch failed: ${upstream.status}` }, {
      status: upstream.status,
      env,
      headers: range ? { 'Content-Range': range } : {},
    });
  }

  const responseHeaders = new Headers(corsHeaders(env));
  for (const name of [
    'content-type', 'content-length', 'content-range', 'accept-ranges',
    'content-disposition', 'etag', 'last-modified',
  ]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  if (!responseHeaders.has('Content-Type') && upstream.status !== 304) {
    responseHeaders.set('Content-Type', 'video/mp4');
  }
  responseHeaders.set('Cache-Control', 'no-store');
  responseHeaders.set('X-Content-Type-Options', 'nosniff');
  // A CDN returning HTML must not be able to execute script on this origin.
  responseHeaders.set('Content-Security-Policy', "default-src 'none'; sandbox");

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

/** Convert SubRip (.srt) subtitles to WebVTT so <track> can load them. */
export function toWebVtt(text) {
  const cleaned = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/^\s*WEBVTT/.test(cleaned)) return cleaned;
  const converted = cleaned.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{1,3})/g, '$1.$2');
  return `WEBVTT\n\n${converted}`;
}

/** GET /api/proxy/caption?url=... */
export async function proxyCaption(request, env = {}) {
  const requestUrl = new URL(request.url);
  const rawUrl = requestUrl.searchParams.get('url');
  assertProxyConfigured(env);
  validateProxyTarget(rawUrl, env);
  await assertProxySignature(env, '/api/proxy/caption', rawUrl, requestUrl.searchParams);

  const upstream = await fetchProxyTarget(rawUrl, env, {
    method: request.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: { 'User-Agent': WEB_USER_AGENT, Accept: '*/*', Referer: STREAM_REFERER },
    signal: request.signal,
  }, TIMEOUTS.caption);

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    return errorResponse(`Caption fetch failed: ${upstream.status}`, upstream.status, env);
  }

  const text = request.method === 'HEAD' ? null : toWebVtt(await readTextWithLimits(upstream, {
    maxBytes: MAX_CAPTION_BYTES,
    timeoutMs: TIMEOUTS.caption,
    tooLargeStatus: 413,
    tooLargeMessage: 'Caption file is too large',
  }));
  return new Response(text, {
    status: 200,
    headers: {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(env),
    },
  });
}
