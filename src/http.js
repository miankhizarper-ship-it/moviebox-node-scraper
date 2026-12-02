/**
 * Small HTTP helpers shared by every route: timeouts, JSON responses, CORS.
 */

import { TIMEOUTS } from './constants.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/**
 * fetch() with a timeout that only covers connecting and receiving the
 * response headers. Once headers arrive the timer is cleared, so a response
 * body that is still streaming (a video) is never cut off by this timeout.
 *
 * An optional external signal (e.g. request.signal, or an AbortController
 * used to cancel losing requests) is honoured as well.
 */
export async function fetchWithTimeout(url, options = {}, timeoutMs = TIMEOUTS.api) {
  const controller = new AbortController();
  // The caller's signal must remain connected even after response headers
  // arrive: it can then cancel a streaming body or a losing mirror probe.
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const timer = setTimeout(() => {
    controller.abort(new Error(`Upstream timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    return await fetch(url, { ...options, signal });
  } catch (error) {
    if (controller.signal.aborted) throw new HttpError(504, 'Upstream request timed out');
    if (options.signal?.aborted) throw error;
    console.warn('[upstream] connection failed:', error?.message || error);
    throw new HttpError(502, 'Unable to reach upstream service');
  } finally {
    clearTimeout(timer);
  }
}

/** Read a small upstream text body with both a byte limit and a body timeout. */
export async function readTextWithLimits(response, {
  maxBytes = 10 * 1024 * 1024,
  timeoutMs = TIMEOUTS.api,
  tooLargeStatus = 502,
  tooLargeMessage = 'Upstream response is too large',
} = {}) {
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError(tooLargeStatus, tooLargeMessage);
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reader.cancel('Upstream body timed out').catch(() => {});
      reject(new HttpError(504, 'Upstream response body timed out'));
    }, timeoutMs);
  });
  const read = async () => {
    let bytesRead = 0;
    let text = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytesRead += value.byteLength;
        if (bytesRead > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new HttpError(tooLargeStatus, tooLargeMessage);
        }
        text += decoder.decode(value, { stream: true });
      }
      return text + decoder.decode();
    } finally {
      reader.releaseLock();
    }
  };
  try {
    return await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Python preserves arbitrary-size integer IDs. JavaScript numbers do not, so
 * retain unsafe integer literals as decimal strings before they can be used
 * as subject, stream, or caption IDs. Node 22 and workerd expose the original
 * JSON token via the ES2024 reviver context.
 */
export function parseUpstreamJson(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      if (!context || typeof context.source !== 'string') {
        throw new Error('This runtime cannot safely parse a large JSON integer');
      }
      if (/^-?\d+$/.test(context.source)) return context.source;
    }
    return value;
  });
}

export async function readJsonResponse(response, { timeoutMs = TIMEOUTS.api, allowInvalid = false } = {}) {
  const text = await readTextWithLimits(response, { timeoutMs });
  try {
    return parseUpstreamJson(text);
  } catch {
    if (allowInvalid) return {};
    throw new HttpError(502, 'Malformed or unsupported JSON from upstream');
  }
}

const ALLOWED_HEADERS = [
  'Content-Type',
  'Authorization',
  'User-Agent',
  'Referer',
  'X-Client-Info',
  'X-Request-Lang',
  'X-Vip-Restrict',
  'X-No-High-Risk-Restrict',
  'X-Source',
  'Range',
  'If-Range',
  'If-None-Match',
  'If-Modified-Since',
].join(',');

/**
 * CORS headers. Set CORS_ORIGIN (e.g. https://your-site.pages.dev) to lock
 * the API down to your own front end; it defaults to "*" for backwards
 * compatibility.
 */
export function corsHeaders(env = {}) {
  return {
    'Access-Control-Allow-Origin': (env && env.CORS_ORIGIN) || '*',
    'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, X-Edge-Cache',
    'Access-Control-Max-Age': '86400',
  };
}

export function jsonResponse(data, { status = 200, env = {}, headers = {} } = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(env),
      ...headers,
    },
  });
}

export function errorResponse(message, status = 500, env = {}) {
  return jsonResponse({ error: message }, { status, env });
}

/** Parse an integer query param, clamped to [min, max]. */
export function parseIntParam(value, fallback, min = 1, max = 100) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** Subject ids are opaque, but they must never contain URL-breaking characters. */
export function assertSubjectId(value) {
  const id = String(value ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new HttpError(400, 'Invalid subject_id');
  }
  return id;
}

/** detailPath is echoed back to upstream in a URL path and a query string. */
export function assertDetailPath(value) {
  if (value === null || value === undefined || value === '') return null;
  const detailPath = String(value).trim();
  if (detailPath.length > 200 || /[\u0000-\u001f\u007f\s]/.test(detailPath)) {
    throw new HttpError(400, 'Invalid detail_path');
  }
  return detailPath;
}
