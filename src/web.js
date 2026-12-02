/**
 * MovieBox's H5 (website) API. This is a different backend from the mobile
 * API, so its paths, guest-token clock, and response shapes must not be mixed.
 * It provides a fallback when the legacy mobile bootstrap host is unavailable.
 */

import { WEB_USER_AGENT } from './constants.js';
import { md5Hex } from './crypto.js';
import { HttpError, fetchWithTimeout, readJsonResponse } from './http.js';

export const WEB_API_BASES = [
  'https://h5-api.aoneroom.com',
  'https://movieboxonline.net',
  'https://movieboxhd.net',
];
const PREFIX = '/wefeed-h5api-bff';
const SITE_ORIGIN = 'https://movieboxonline.net';
const TIMEOUT_MS = 5_000;

/** H5's client token uses Unix seconds; the mobile API uses milliseconds. */
export function webClientToken(now = Date.now()) {
  const seconds = String(Math.floor(now / 1000));
  return `${seconds},${md5Hex(seconds.split('').reverse().join(''))}`;
}

export function tokenFromHeaders(headers) {
  const raw = headers.get('x-user');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const token = typeof parsed === 'string' ? parsed : parsed?.token;
    return typeof token === 'string' && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
}

// The API hostname is not itself a website origin. For H5 requests sent to
// it, identify the public site; site mirrors use their own origin instead.
export function webOrigin(base) {
  return base === WEB_API_BASES[0] ? SITE_ORIGIN : base;
}

function hostHeaders(base, token = '', refererPath = '/') {
  const origin = webOrigin(base);
  const headers = {
    'User-Agent': WEB_USER_AGENT,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Client-Info': '{"timezone":"Asia/Calcutta"}',
    'X-Request-Lang': 'en',
    'X-Client-Token': webClientToken(),
    Origin: origin,
    Referer: `${origin}${refererPath}`,
    Authorization: token ? `Bearer ${token}` : '',
  };
  return headers;
}

export class WebMovieBoxClient {
  constructor() {
    this.token = null;
    this.preferredBase = null;
  }

  orderedBases() {
    return this.preferredBase
      ? [this.preferredBase, ...WEB_API_BASES.filter((base) => base !== this.preferredBase)]
      : WEB_API_BASES;
  }

  /** Obtain an anonymous web token, never storing an in-flight promise globally. */
  async bootstrapToken(force = false) {
    if (this.token && !force) return this.token;
    if (force) this.token = null;

    const failures = [];
    for (const base of this.orderedBases()) {
      try {
        const response = await fetchWithTimeout(`${base}${PREFIX}/subject/search-suggest`, {
          method: 'POST',
          headers: hostHeaders(base),
          body: JSON.stringify({ keyword: 'movie', perPage: 10 }),
          redirect: 'manual',
        }, TIMEOUT_MS);
        const token = response.ok ? tokenFromHeaders(response.headers) : null;
        await response.body?.cancel().catch(() => {});
        if (token) {
          this.token = token;
          this.preferredBase = base;
          return token;
        }
        failures.push(`${new URL(base).hostname}: HTTP ${response.status}, no guest token`);
      } catch (error) {
        failures.push(`${new URL(base).hostname}: ${error.status === 504 ? 'timeout' : 'unreachable'}`);
      }
    }
    console.warn('[moviebox] web guest token unavailable:', failures.join('; '));
    throw new HttpError(502, 'MovieBox web authentication is unavailable');
  }

  /** Try the H5 API host and the website mirrors. */
  async request(path, { method = 'GET', body = null, validate = null, authenticated = true, refererPath = '/' } = {}) {
    // Detail and suggestions are public on some mirrors. Avoid requiring a
    // guest token for those endpoints, but obtain one if a mirror demands it.
    let token = authenticated ? await this.bootstrapToken() : null;
    let triedAnonymousAuth = Boolean(token);
    let refreshed = false;
    const failures = [];

    for (const base of this.orderedBases()) {
      let retry = true;
      while (retry) {
        retry = false;
        try {
          const response = await fetchWithTimeout(`${base}${PREFIX}${path}`, {
            method,
            headers: hostHeaders(base, token, refererPath),
            body: body == null ? undefined : JSON.stringify(body),
            redirect: 'manual',
          }, TIMEOUT_MS);

          const canAuthenticate = !token && !triedAnonymousAuth;
          const canRefresh = Boolean(token) && !refreshed;
          if ([401, 403, 441].includes(response.status) && (canAuthenticate || canRefresh)) {
            await response.body?.cancel().catch(() => {});
            if (canAuthenticate) {
              triedAnonymousAuth = true;
              const usedCachedToken = Boolean(this.token);
              token = await this.bootstrapToken();
              // A token minted just now need not be minted again if the same
              // host is blocked; continue to the remaining mirrors instead.
              if (!usedCachedToken) refreshed = true;
            } else {
              refreshed = true;
              token = await this.bootstrapToken(true);
            }
            retry = true;
            continue;
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            failures.push(`${new URL(base).hostname}: HTTP ${response.status}`);
            continue;
          }

          const data = await readJsonResponse(response, { timeoutMs: TIMEOUT_MS });
          if (!data || typeof data !== 'object' || (data.code != null && Number(data.code) !== 0) || (validate && !validate(data))) {
            failures.push(`${new URL(base).hostname}: invalid API response`);
            continue;
          }
          const rotatedToken = tokenFromHeaders(response.headers);
          if (rotatedToken) this.token = rotatedToken;
          this.preferredBase = base;
          return data;
        } catch (error) {
          failures.push(`${new URL(base).hostname}: ${error.status === 504 ? 'timeout' : 'unavailable'}`);
        }
      }
    }
    console.warn('[moviebox] web request failed:', failures.join('; '));
    throw new HttpError(502, 'MovieBox web API is unavailable');
  }

  async search(query, page, perPage) {
    const response = await this.request('/subject/search', {
      method: 'POST',
      body: { keyword: query, page, perPage, subjectType: 0 },
      validate: (data) => Array.isArray(data?.data?.items ?? data?.data?.list),
    });
    return response.data.items ?? response.data.list;
  }

  async suggest(query) {
    const response = await this.request('/subject/search-suggest', {
      method: 'POST',
      body: { keyword: query, perPage: 10 },
      authenticated: false,
      validate: (data) => Array.isArray(data?.data?.items),
    });
    return response.data.items;
  }

  async detailData(detailPath) {
    const response = await this.request(`/detail?detailPath=${encodeURIComponent(detailPath)}`, {
      authenticated: false,
      validate: (data) => Boolean(data?.data?.subject && typeof data.data.subject === 'object'),
    });
    return response.data;
  }

  async detail(detailPath) {
    return (await this.detailData(detailPath)).subject;
  }

  async captions(subjectId, streamId, detailPath, format = 'MP4') {
    const params = new URLSearchParams({ format, id: streamId, subjectId, detailPath });
    const response = await this.request(`/subject/caption?${params}`, {
      authenticated: false,
      refererPath: `/play/${encodeURIComponent(detailPath)}`,
      validate: (value) => Array.isArray(value?.data) || Array.isArray(value?.data?.captions) || Array.isArray(value?.data?.extCaptions),
    });
    const data = response.data;
    return Array.isArray(data) ? data : (data.captions ?? data.extCaptions);
  }
}
