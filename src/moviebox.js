/**
 * MovieBox scraper engine.
 *
 * Pure Web-standard code: no Express, no node: imports, no Buffer. The same
 * module is used by the Cloudflare Worker (src/index.js), the Cloudflare Pages
 * Function (functions/[[path]].js) and the local/Vercel Node server (server.js).
 */

import {
  BOOTSTRAP_URL,
  MODERN_USER_AGENT,
  NATIVE_API_BASE,
  NATIVE_API_BASES,
  SECRET_KEY_ALT_B64,
  SECRET_KEY_DEFAULT_B64,
  TIMEOUTS,
  WEB_DOMAINS,
  WEB_USER_AGENT,
} from './constants.js';
import { base64ToBytes, base64ToUtf8, bytesToBase64, hmacMd5Bytes, md5Hex, randomHex, toBytes } from './crypto.js';
import { HttpError, fetchWithTimeout, readJsonResponse } from './http.js';
import { WebMovieBoxClient, webClientToken, webOrigin } from './web.js';

// --- Request signing ---------------------------------------------------------

export function generateXClientToken(timestamp) {
  const ts = String(timestamp);
  const reversed = ts.split('').reverse().join('');
  return `${ts},${md5Hex(reversed)}`;
}

export function generateClientInfo(deviceId) {
  return JSON.stringify({
    package_name: 'com.community.mbox.in',
    version_name: '4.0.03.0920.03',
    version_code: 50020130,
    os: 'android',
    os_version: '14',
    device_id: deviceId,
    install_store: 'official',
    gaid: '1b2212c1-dadf-43c3-a0c8-bd6ce48ae22d',
    brand: 'Google',
    model: 'Pixel 8',
    system_language: 'en',
    net: 'NETWORK_WIFI',
    region: 'IN',
    timezone: 'Asia/Calcutta',
    sp_code: '',
  });
}

export function getSecretBytes(useAlt = false) {
  const outer = useAlt ? SECRET_KEY_ALT_B64 : SECRET_KEY_DEFAULT_B64;
  const inner = base64ToUtf8(outer);
  return base64ToBytes(inner);
}

export function buildCanonicalString(method, accept, contentType, url, body, timestamp) {
  const parsed = new URL(url);
  const pathName = parsed.pathname || '/';
  let canonicalUrl = pathName;

  if (parsed.search) {
    const pairs = [];
    for (const part of parsed.search.slice(1).split('&')) {
      if (!part) continue;
      const [key, rawValue = ''] = part.split('=');
      pairs.push([key, rawValue]);
    }
    pairs.sort(([a], [b]) => a.localeCompare(b));
    canonicalUrl = `${pathName}?${pairs.map(([k, v]) => `${k}=${v}`).join('&')}`;
  }

  const bodyBytes = body ? toBytes(body) : null;
  const bodyLength = bodyBytes ? String(bodyBytes.length) : '';
  const bodyHash = bodyBytes ? md5Hex(bodyBytes.subarray(0, 102400)) : '';

  return [
    String(method).toUpperCase(),
    accept || '',
    contentType || '',
    bodyLength,
    String(timestamp),
    bodyHash,
    canonicalUrl,
  ].join('\n');
}

export function generateXTrSignature(method, accept, contentType, url, body, timestamp, useAlt = false) {
  const canonical = buildCanonicalString(method, accept, contentType, url, body, timestamp);
  const key = getSecretBytes(useAlt);
  const digest = hmacMd5Bytes(key, canonical);
  return `${timestamp}|2|${bytesToBase64(digest)}`;
}

export function buildAuthHeaders(method, url, body = null, token = null, deviceId = null, useAlt = false) {
  const timestamp = Date.now();
  const devId = deviceId || randomHex(16);
  const headers = {
    'user-agent': MODERN_USER_AGENT,
    accept: 'application/json',
    'content-type': 'application/json',
    'x-client-token': generateXClientToken(timestamp),
    'x-tr-signature': generateXTrSignature(method, 'application/json', 'application/json', url, body, timestamp, useAlt),
    'x-client-info': generateClientInfo(devId),
    'x-client-status': '0',
  };

  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

/** Pull the real manifest URL out of an Edge-Cache-Cookie / CloudFront policy. */
export function extractPolicyResource(signCookie) {
  if (!signCookie) return null;

  const edgeMatch = signCookie.match(/Edge-Cache-Cookie=urlprefix=([^:;\s]+)/);
  if (edgeMatch) {
    try {
      const decoded = base64ToUtf8(edgeMatch[1]).replace(/\/+$/, '');
      return `${decoded}/index.mpd`;
    } catch {
      // ignore
    }
  }

  const cfMatch = signCookie.match(/CloudFront-Policy=([^;]+)/);
  if (cfMatch) {
    const raw = cfMatch[1];
    for (const kind of ['cf', 'std']) {
      try {
        const base = kind === 'cf' ? raw.replace(/-/g, '+').replace(/_/g, '=') : raw;
        const padded = base + '='.repeat((4 - (base.length % 4)) % 4);
        const parsed = JSON.parse(new TextDecoder().decode(base64ToBytes(padded)));
        for (const statement of parsed.Statement || []) {
          if (statement.Resource) {
            return `${String(statement.Resource).replace(/\*+$/, '').replace(/\/+$/, '')}/index.mpd`;
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return null;
}

const QUALITY_STEPS = [2160, 1440, 1080, 720, 480, 360, 240];

function qualityFromResolution(resolution) {
  const resStr = String(resolution || '');
  for (const q of QUALITY_STEPS) {
    if (resStr.includes(String(q))) return q;
  }
  return 0;
}

function toMegabytes(size) {
  const sizeBytes = Number(size || 0);
  return sizeBytes ? Number((sizeBytes / (1024 * 1024)).toFixed(1)) : 0;
}

// --- Engine ------------------------------------------------------------------

export class MovieBoxEngine {
  constructor() {
    // Workers prohibit random number generation during module initialization.
    // Lazily initialize this on the first request instead.
    this.deviceId = null;
    this.bearerToken = null;
    this.nativeBase = NATIVE_API_BASE;
    this.nativeBootstrapRetryAt = 0;
    this.web = new WebMovieBoxClient();
  }

  getDeviceId() {
    if (!this.deviceId) this.deviceId = randomHex(16);
    return this.deviceId;
  }

  async bootstrapToken(force = false) {
    if (this.bearerToken && !force) return this.bearerToken;
    if (!force && Date.now() < this.nativeBootstrapRetryAt) {
      throw new HttpError(502, 'MovieBox mobile authentication is temporarily unavailable');
    }
    if (force) this.bearerToken = null;

    const failures = [];
    const tryHost = async (url, base, signal) => {
      const hostname = new URL(url).hostname;
      try {
        // Every candidate must be signed for its own URL, using the same
        // device identity as subsequent mobile API requests.
        const headers = buildAuthHeaders('GET', url, null, null, this.getDeviceId(), false);
        const response = await fetchWithTimeout(url, { method: 'GET', headers, signal, redirect: 'manual' }, 5_000);
        const xUser = response.headers.get('x-user');
        await response.body?.cancel().catch(() => {});
        let token = null;
        try {
          const parsed = xUser && JSON.parse(xUser);
          const value = typeof parsed === 'string' ? parsed : parsed?.token;
          if (typeof value === 'string' && value.trim()) token = value.trim();
        } catch {
          // A malformed header must not stop other hosts from being tried.
        }
        if (response.ok && token) return { token, base };
        failures.push(`${hostname}: HTTP ${response.status}, no guest token`);
      } catch (error) {
        if (!signal?.aborted) failures.push(`${hostname}: ${error.status === 504 ? 'timeout' : 'unreachable'}`);
      }
      throw new Error('Mobile bootstrap host did not provide a token');
    };

    // Preserve the existing host when it still works. If it is gone or is
    // region-blocked, probe the known mobile BFF hosts concurrently instead
    // of failing search at the first missing x-user header.
    try {
      const result = await tryHost(BOOTSTRAP_URL, NATIVE_API_BASE);
      this.nativeBase = result.base;
      this.bearerToken = result.token;
      this.nativeBootstrapRetryAt = 0;
      return result.token;
    } catch {
      // Continue to the mobile host pool.
    }

    const legacy = new URL(BOOTSTRAP_URL);
    const suffix = `${legacy.pathname}${legacy.search}`;
    const controllers = NATIVE_API_BASES.map(() => new AbortController());
    try {
      const attempts = NATIVE_API_BASES.map(async (base, index) => {
        const signal = controllers[index].signal;
        try {
          return await tryHost(`${base}${suffix}`, base, signal);
        } catch {
          if (signal.aborted) throw new Error('Mobile bootstrap cancelled');
          return tryHost(`${base}/wefeed-mobile-bff/tab-operating?page=1&tabId=0&version=`, base, signal);
        }
      });
      const result = await Promise.any(attempts);
      this.nativeBase = result.base;
      this.bearerToken = result.token;
      this.nativeBootstrapRetryAt = 0;
      return result.token;
    } catch {
      // Avoid immediately repeating a full blocked-host sweep for every
      // detail/stream/caption request in the same isolate. No I/O promise is
      // shared across Worker requests; a later request retries after 30 s.
      this.nativeBootstrapRetryAt = Date.now() + 30_000;
      console.warn('[moviebox] mobile guest token unavailable:', failures.join('; '));
      throw new HttpError(502, 'MovieBox mobile authentication is unavailable');
    } finally {
      controllers.forEach((controller) => controller.abort());
    }
  }

  async apiRequest(method, pathOrUrl, bodyDict = null, useToken = true, retryAuth = true) {
    // Keep a per-request snapshot: another concurrent request may refresh the
    // isolate's token while this request is probing alternative hosts.
    const requestToken = useToken ? (this.bearerToken || await this.bootstrapToken()) : null;

    const absolute = /^https?:\/\//.test(pathOrUrl);
    const bases = absolute ? [null] : [this.nativeBase, ...NATIVE_API_BASES.filter((base) => base !== this.nativeBase)];
    const bodyStr = bodyDict !== null && bodyDict !== undefined ? JSON.stringify(bodyDict) : null;
    const upperMethod = method.toUpperCase();
    const errors = [];

    const attempt = async (base, signal) => {
      const fullUrl = absolute ? pathOrUrl : `${base}${pathOrUrl}`;
      try {
        const headers = buildAuthHeaders(upperMethod, fullUrl, bodyStr, requestToken, this.getDeviceId(), false);
        const response = await fetchWithTimeout(fullUrl, {
          method: upperMethod,
          headers,
          body: upperMethod === 'POST' && bodyStr ? bodyStr : undefined,
          signal,
          redirect: 'manual',
        }, TIMEOUTS.api);
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          throw new HttpError(response.status, `Upstream HTTP ${response.status}`);
        }
        const data = await readJsonResponse(response);
        // Some hosts return HTTP 200 with a MovieBox error envelope. Do not
        // mistake it for a successful response and mask a healthy alternate.
        if (!data || typeof data !== 'object' || Array.isArray(data) || (data.code != null && Number(data.code) !== 0)) {
          throw new HttpError(502, 'Invalid MovieBox mobile API response');
        }
        return { data, base };
      } catch (error) {
        if (!signal?.aborted) errors.push({ host: new URL(fullUrl).hostname, status: error.status });
        throw error;
      }
    };

    try {
      const result = await attempt(bases[0]);
      return result.data;
    } catch (error) {
      // Mobile guest credentials may expire. Refresh exactly once before
      // continuing, instead of exposing an upstream 401 to the browser.
      if (useToken && retryAuth && [401, 441].includes(error.status)) {
        await this.bootstrapToken(true);
        return this.apiRequest(method, pathOrUrl, bodyDict, useToken, false);
      }
    }

    const alternatives = bases.slice(1);
    if (alternatives.length) {
      const controllers = alternatives.map(() => new AbortController());
      try {
        const result = await Promise.any(alternatives.map((base, index) => attempt(base, controllers[index].signal)));
        this.nativeBase = result.base;
        return result.data;
      } catch {
        // All mobile hosts failed. The caller can fall back to the web API.
      } finally {
        controllers.forEach((controller) => controller.abort());
      }
    }

    if (useToken && retryAuth && errors.some((error) => [401, 441].includes(error.status))) {
      await this.bootstrapToken(true);
      return this.apiRequest(method, pathOrUrl, bodyDict, useToken, false);
    }
    console.warn('[moviebox] mobile API unavailable:', errors.map((error) => `${error.host}: ${error.status || 'unreachable'}`).join('; '));
    throw new HttpError(502, 'MovieBox mobile API is unavailable');
  }

  async search(query, page = 1, perPage = 20) {
    let rawItems;
    try {
      const payload = { keyword: query, page, perPage };
      const data = await this.apiRequest('POST', '/wefeed-mobile-bff/subject-api/search', payload);
      rawItems = data?.data?.items ?? data?.data?.list;
      if (!Array.isArray(rawItems)) throw new HttpError(502, 'Invalid mobile search response');
    } catch {
      // The mobile guest bootstrap host is often unavailable from Cloudflare
      // regions. H5 uses a different endpoint and its own anonymous token.
      console.warn('[moviebox] mobile search unavailable; trying the web API');
      try {
        rawItems = await this.web.search(query, page, perPage);
      } catch {
        throw new HttpError(502, 'MovieBox search is unavailable from this deployment. Please try again later.');
      }
    }

    return rawItems.filter((item) => item && typeof item === 'object').map((item) => {
      const sub = item.subject || item;
      return {
        subject_id: String(sub.subjectId ?? ''),
        title: sub.title,
        type: Number(sub.subjectType) === 1 ? 'Movie' : 'Series',
        subject_type: sub.subjectType,
        release_date: sub.releaseDate,
        imdb_rating: sub.imdbRatingValue,
        genre: sub.genre,
        cover: sub.cover && typeof sub.cover === 'object' ? sub.cover.url : null,
        detail_path: sub.detailPath,
        language: sub.language,
      };
    });
  }

  async getDetails(subjectId, requestedDetailPath = null) {
    let data;
    try {
      const response = await this.apiRequest(
        'GET',
        `/wefeed-mobile-bff/subject-api/get?subjectId=${encodeURIComponent(subjectId)}`,
      );
      data = response?.data;
      if (!data || typeof data !== 'object' || !data.subjectId) throw new HttpError(502, 'Invalid mobile detail response');
    } catch {
      if (!requestedDetailPath) {
        throw new HttpError(502, 'MovieBox details are unavailable. Retry with detail_path from search results.');
      }
      try {
        data = await this.web.detail(requestedDetailPath);
        if (String(data.subjectId ?? '') !== String(subjectId)) {
          throw new HttpError(502, 'MovieBox detail does not match subject_id');
        }
      } catch {
        throw new HttpError(502, 'MovieBox details are unavailable from this deployment.');
      }
    }
    const detailUrl = data.detailUrl || '';
    const detailPath = data.detailPath || (detailUrl.includes('/') ? detailUrl.split('/').pop() : detailUrl) || requestedDetailPath;

    return {
      subject_id: String(data.subjectId ?? ''),
      title: data.title,
      subject_type: data.subjectType,
      type: Number(data.subjectType) === 1 ? 'Movie' : 'Series',
      description: data.description,
      release_date: data.releaseDate,
      duration: data.duration,
      imdb_rating: data.imdbRatingValue,
      genre: data.genre,
      country: data.countryName,
      language: data.language,
      cover: data.cover && typeof data.cover === 'object' ? data.cover.url : null,
      detail_path: detailPath,
      dubs: (data.dubs || []).filter(Boolean).map((dub) => ({
        subject_id: String(dub.subjectId ?? ''),
        lang_name: dub.lanName,
        language: dub.language,
      })),
    };
  }

  async getEpisodes(subjectId) {
    const res = await this.apiRequest(
      'GET',
      `/wefeed-mobile-bff/subject-api/season-info?subjectId=${encodeURIComponent(subjectId)}`,
    );
    const seasons = res?.data?.seasons || [];
    return seasons.map((season) => ({
      season: season.se ?? 1,
      episode_count: season.maxEp ?? 1,
      resolutions: season.resolutions || [],
    }));
  }

  /**
   * Ask one web mirror for playable streams.
   * Resolves with { streams, seen } or rejects when the mirror has none.
   */
  async fetchWebStreams(domain, { subjectId, season, episode, detailPath, token, signal }) {
    const seen = new Set();
    const playUrl =
      `${domain}/wefeed-h5api-bff/subject/play` +
      `?subjectId=${encodeURIComponent(subjectId)}&se=${season}&ep=${episode}` +
      `&detailPath=${encodeURIComponent(detailPath)}` +
      '&streamSignType=1&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1';
    const origin = webOrigin(domain);
    const referer =
      `${origin}/movies/${encodeURIComponent(detailPath)}` +
      `?id=${encodeURIComponent(subjectId)}&type=/movie/detail&detailSe=&detailEp=&lang=en`;

    const response = await fetchWithTimeout(
      playUrl,
      {
        method: 'GET',
        headers: {
          'User-Agent': WEB_USER_AGENT,
          Referer: referer,
          Accept: 'application/json',
          'x-client-info': '{"timezone":"Asia/Calcutta"}',
          'x-request-lang': 'en',
          'x-vip-restrict': '0',
          'x-no-high-risk-restrict': '0',
          'x-source': 'moviebox',
          'x-client-token': webClientToken(),
          Origin: origin,
          Authorization: `Bearer ${token}`,
        },
        signal,
      },
      TIMEOUTS.streamProbe,
    );

    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(response.status, `Web playback returned HTTP ${response.status}`);
    }

    const data = await readJsonResponse(response, { timeoutMs: TIMEOUTS.streamProbe });
    const rawStreams = data?.data?.streams || [];
    const dashItems = data?.data?.dash || [];
    const streams = [];

    for (const st of rawStreams) {
      const url = st.url;
      if (!url || seen.has(url)) continue;
      seen.add(url);

      const resStr = String(st.resolutions || 'unknown');
      const qualityValue = qualityFromResolution(resStr);

      streams.push({
        source: `Web CDN (${domain})`,
        format: st.format || 'MP4',
        quality: qualityValue ? `${qualityValue}p` : resStr,
        quality_value: qualityValue,
        resolution_tag: resStr,
        url,
        size_mb: toMegabytes(st.size),
        codec: st.codecName,
        duration_sec: st.duration,
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Referer: referer,
          Origin: origin,
        },
      });
    }

    for (const d of dashItems) {
      const url = d.url;
      const cookie = d.signCookie;
      const extractedMpd = cookie ? extractPolicyResource(cookie) : null;
      const finalUrl = extractedMpd || url;
      if (!finalUrl || seen.has(finalUrl)) continue;
      seen.add(finalUrl);

      const resTag = String(d.resolutions || 'adaptive');
      streams.push({
        source: `Web DASH (${domain})`,
        format: 'DASH',
        quality: resTag.includes('1080') ? '1080p (Adaptive)' : 'Adaptive',
        quality_value: resTag.includes('1080') ? 1080 : 999,
        resolution_tag: resTag,
        url: finalUrl,
        size_mb: 0,
        codec: 'hevc/h264',
        duration_sec: null,
        cookie,
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Referer: referer,
          Origin: origin,
        },
      });
    }

    if (!streams.length) {
      throw new Error(`${domain} returned no streams`);
    }
    return { streams, seen };
  }

  async getStreams(subjectId, season = 0, episode = 0, detailPath = null) {
    let resolvedDetailPath = detailPath;
    if (!resolvedDetailPath) {
      try {
        const details = await this.getDetails(subjectId);
        resolvedDetailPath = details.detail_path || '';
      } catch {
        resolvedDetailPath = '';
      }
    }

    let mobileToken = null;
    try {
      mobileToken = await this.bootstrapToken();
    } catch {
      // Web playback can still work when all mobile bootstrap hosts fail.
    }
    let webToken = this.web.token;
    if (!webToken && !mobileToken) {
      try {
        webToken = await this.web.bootstrapToken();
      } catch {
        throw new HttpError(502, 'MovieBox playback is unavailable from this deployment.');
      }
    }
    const streams = [];
    const seen = new Set();

    // Keep the old mobile-token behavior as a fallback, but prefer the H5
    // token when one was minted by web search. They are distinct credentials.
    const probeWeb = async (token) => {
      const controllers = WEB_DOMAINS.map(() => new AbortController());
      const attempts = WEB_DOMAINS.map((domain, index) =>
        this.fetchWebStreams(domain, {
          subjectId,
          season,
          episode,
          detailPath: resolvedDetailPath,
          token,
          signal: controllers[index].signal,
        }),
      );
      try {
        return { winner: await Promise.any(attempts), authFailure: false };
      } catch (error) {
        const authFailure = error?.errors?.some((cause) => [401, 403, 441].includes(cause?.status)) || false;
        return { winner: null, authFailure };
      } finally {
        controllers.forEach((controller) => controller.abort());
      }
    };

    let probe = await probeWeb(webToken || mobileToken);
    if (!probe.winner && (!webToken || probe.authFailure)) {
      try {
        // If a mobile token did not work, try a web guest token. If a cached
        // web token was rejected, refresh it once before retrying the mirrors.
        webToken = await this.web.bootstrapToken(Boolean(webToken));
        probe = await probeWeb(webToken);
      } catch {
        // Native playback may still provide streams below.
      }
    }
    if (probe.winner) {
      streams.push(...probe.winner.streams);
      probe.winner.seen.forEach((url) => seen.add(url));
    }

    try {
      const nativeUrl = `/wefeed-mobile-bff/subject-api/play-info?subjectId=${encodeURIComponent(subjectId)}&se=${season}&ep=${episode}`;
      const nativeData = mobileToken ? await this.apiRequest('GET', nativeUrl).then((body) => body?.data || {}) : {};
      for (const st of nativeData.streams || []) {
        const rawUrl = st.url;
        if (!rawUrl || rawUrl.includes('b164fbfb4347792950bdfbfb563d39d9')) continue;

        const cookie = st.signCookie;
        const policyUrl = cookie ? extractPolicyResource(cookie) : null;
        const finalUrl = policyUrl || rawUrl;
        if (seen.has(finalUrl)) continue;
        seen.add(finalUrl);

        const resStr = String(st.resolutions || '');
        const qualityValue = qualityFromResolution(resStr);

        streams.push({
          source: 'Mobile Native CDN',
          format: policyUrl || finalUrl.includes('.mpd') ? 'DASH' : st.format || 'MP4',
          quality: qualityValue ? `${qualityValue}p` : resStr || 'Default',
          quality_value: qualityValue,
          resolution_tag: resStr,
          url: finalUrl,
          size_mb: toMegabytes(st.size),
          codec: st.codecName,
          duration_sec: st.duration,
          headers: {
            'User-Agent': MODERN_USER_AGENT,
            Referer: 'https://api3.aoneroom.com/',
          },
        });
      }
    } catch {
      // ignore
    }

    streams.sort((a, b) => (b.quality_value || 0) - (a.quality_value || 0));
    return streams;
  }

  async getSubtitles(subjectId, streamId = null, season = 0, episode = 0) {
    let resolvedStreamId = streamId;
    if (!resolvedStreamId) {
      try {
        const nativeUrl = `/wefeed-mobile-bff/subject-api/play-info?subjectId=${encodeURIComponent(subjectId)}&se=${season}&ep=${episode}`;
        const rawStreams = await this.apiRequest('GET', nativeUrl).then((body) => body?.data?.streams || []);
        if (rawStreams[0]?.id) resolvedStreamId = String(rawStreams[0].id);
      } catch {
        // ignore
      }
    }

    const subs = [];
    const seen = new Set();

    const addSub = (item) => {
      const url = item?.url;
      if (!url || seen.has(url)) return;
      seen.add(url);
      subs.push({
        id: String(item.id || ''),
        language: item.lanName || item.language || 'English',
        code: item.lan || '',
        url,
        size: item.size,
      });
    };

    if (resolvedStreamId) {
      try {
        const url = `/wefeed-mobile-bff/subject-api/get-stream-captions?subjectId=${encodeURIComponent(subjectId)}&streamId=${encodeURIComponent(resolvedStreamId)}`;
        const data = await this.apiRequest('GET', url).then((body) => body?.data || []);
        const captions = Array.isArray(data) ? data : data.extCaptions || data.captions || [];
        for (const caption of captions) {
          if (caption && typeof caption === 'object') addSub(caption);
        }
      } catch {
        // ignore
      }
    }

    try {
      const resourceId = resolvedStreamId || '0';
      const url = `/wefeed-mobile-bff/subject-api/get-ext-captions?subjectId=${encodeURIComponent(subjectId)}&resourceId=${encodeURIComponent(resourceId)}&episode=${episode}`;
      const data = await this.apiRequest('GET', url).then((body) => body?.data || []);
      const ext = Array.isArray(data) ? data : data.extCaptions || data.captions || [];
      for (const caption of ext) {
        if (caption && typeof caption === 'object') addSub(caption);
      }
    } catch {
      // ignore
    }

    return subs;
  }

  async searchSuggest(query) {
    // Suggestions can be public and can also mint a web guest token. Try the
    // H5 mirrors rather than relying on one host, which may return 429/403.
    const raw = await this.web.suggest(query);
    return raw.filter((item) => item && typeof item === 'object').map((item) => {
      const sub = item.subject || {};
      return {
        title: sub.title || item.word || item.title,
        slug: sub.detailPath || item.detailPath,
        subject_id: String(sub.subjectId || item.subjectId || ''),
      };
    });
  }

  /** Movies (tabId 2) and TV series (tabId 5) feeds. */
  async browse(tabId, { page = 1, perPage = 24, sort = 'RECOMMEND' } = {}) {
    const data = await this.web.request('/subject/filter', {
      method: 'POST',
      body: {
        tabId,
        filter: { sort, genre: 'ALL', country: 'ALL', year: 'ALL', language: 'ALL' },
        page,
        perPage,
      },
      authenticated: false,
      validate: (value) => Array.isArray(value?.data?.items ?? value?.data?.subjects),
    });
    const raw = data?.data?.items || data?.data?.subjects || [];

    return {
      page,
      per_page: perPage,
      total: data?.data?.pager?.totalCount || raw.length,
      items: raw.map((item) => ({
        title: item.title,
        subject_id: String(item.subjectId ?? ''),
        detail_path: item.detailPath,
        cover: item.cover && typeof item.cover === 'object' ? item.cover.url : null,
        rating: item.imdbRatingValue,
        year: item.releaseDate ? String(item.releaseDate).slice(0, 4) : null,
      })),
    };
  }

  async home() {
    return this.web.request('/home?host=moviebox.ph', {
      authenticated: false,
      validate: (value) => Boolean(value?.data && typeof value.data === 'object'),
    });
  }
}

/**
 * One engine per isolate. The bearer token is cached in memory, which is
 * reused across requests handled by the same isolate.
 */
export const engine = new MovieBoxEngine();
