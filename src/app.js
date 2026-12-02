/**
 * Request router.
 *
 * A single fetch-style handler that works unchanged on Cloudflare Workers,
 * Cloudflare Pages Functions and Node (through the small bridge in server.js).
 */

import { CACHE_TTL } from './constants.js';
import { edgeCached } from './cache.js';
import {
  HttpError,
  assertDetailPath,
  assertSubjectId,
  corsHeaders,
  errorResponse,
  jsonResponse,
  parseIntParam,
} from './http.js';
import { engine } from './moviebox.js';
import { buildProxyUrl, proxyCaption, proxyStream } from './proxy.js';

const MAX_QUERY_LENGTH = 120;

function redirect(location, status = 302) {
  return new Response(null, { status, headers: { Location: location } });
}

function withSecurityHeaders(response) {
  if (response.status >= 300 && response.status < 400) return response;
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// --- Route handlers ----------------------------------------------------------

function root() {
  return redirect('/demo/');
}

function health({ env }) {
  return jsonResponse({ ok: true, service: 'moviebox-scraper' }, { env, headers: { 'Cache-Control': 'no-store' } });
}

async function search({ request, url, env, ctx }) {
  const q = String(url.searchParams.get('q') || '').trim();
  if (!q) throw new HttpError(400, 'Missing q parameter');
  if (q.length > MAX_QUERY_LENGTH) throw new HttpError(400, 'q parameter is too long');

  const page = parseIntParam(url.searchParams.get('page'), 1, 1, 500);
  const perPage = parseIntParam(url.searchParams.get('per_page') ?? url.searchParams.get('perPage'), 20, 1, 100);

  return edgeCached(request, env, ctx, CACHE_TTL.search, async () => {
    const results = await engine.search(q, page, perPage);
    return jsonResponse({ query: q, page, results }, { env });
  });
}

async function suggest({ request, url, env, ctx }) {
  const q = String(url.searchParams.get('q') || '').trim();
  if (!q) throw new HttpError(400, 'Missing q parameter');
  if (q.length > MAX_QUERY_LENGTH) throw new HttpError(400, 'q parameter is too long');

  return edgeCached(request, env, ctx, CACHE_TTL.suggest, async () => {
    const suggestions = await engine.searchSuggest(q);
    return jsonResponse({ suggestions }, { env });
  });
}

async function detail({ request, url, env, ctx, params }) {
  const subjectId = assertSubjectId(params[0]);
  const detailPath = assertDetailPath(url.searchParams.get('detail_path'));

  return edgeCached(request, env, ctx, CACHE_TTL.detail, async () => {
    const data = await engine.getDetails(subjectId, detailPath);
    return jsonResponse(data, { env });
  });
}

async function episodes({ request, url, env, ctx, params }) {
  const subjectId = assertSubjectId(params[0]);
  const detailPath = assertDetailPath(url.searchParams.get('detail_path'));

  return edgeCached(request, env, ctx, CACHE_TTL.episodes, async () => {
    const seasons = await engine.getEpisodes(subjectId, detailPath);
    return jsonResponse({ subject_id: subjectId, seasons }, { env });
  });
}

async function streams({ url, env, params }) {
  const subjectId = assertSubjectId(params[0]);
  const season = parseIntParam(url.searchParams.get('se'), 0, 0, 99);
  const episode = parseIntParam(url.searchParams.get('ep'), 0, 0, 9999);
  const detailPath = assertDetailPath(url.searchParams.get('detail_path'));

  // Upstream media URLs may be short-lived; never cache them at the edge.
  const resolved = await engine.getStreams(subjectId, season, episode, detailPath);
  const withProxy = await Promise.all(
    resolved.map(async (stream) => ({
      ...stream,
      proxy_url: await buildProxyUrl(env, '/api/proxy/stream', stream.url, stream.headers || {}),
    })),
  );
  return jsonResponse(
    { subject_id: subjectId, season, episode, count: withProxy.length, streams: withProxy },
    { env, headers: { 'Cache-Control': 'no-store' } },
  );
}

async function captions({ url, env, params }) {
  const subjectId = assertSubjectId(params[0]);
  const season = parseIntParam(url.searchParams.get('se'), 0, 0, 99);
  const episode = parseIntParam(url.searchParams.get('ep'), 0, 0, 9999);
  const streamIdParam = url.searchParams.get('stream_id');
  if (streamIdParam && !/^[A-Za-z0-9_-]{1,64}$/.test(streamIdParam)) {
    throw new HttpError(400, 'Invalid stream_id');
  }
  const detailPath = assertDetailPath(url.searchParams.get('detail_path'));
  const format = (url.searchParams.get('format') || 'MP4').toUpperCase();
  if (!['MP4', 'DASH', 'HLS'].includes(format)) throw new HttpError(400, 'Invalid stream format');

  const resolved = await engine.getSubtitles(subjectId, streamIdParam, season, episode, detailPath, format);
  const withProxy = await Promise.all(
    resolved.map(async (caption) => ({
      ...caption,
      proxy_url: await buildProxyUrl(env, '/api/proxy/caption', caption.url),
    })),
  );
  return jsonResponse(
    { subject_id: subjectId, season, episode, count: withProxy.length, captions: withProxy },
    { env, headers: { 'Cache-Control': 'no-store' } },
  );
}

function browseHandler(tabId) {
  return async function browse({ request, url, env, ctx }) {
    const page = parseIntParam(url.searchParams.get('page'), 1, 1, 500);
    const perPage = parseIntParam(url.searchParams.get('per_page') ?? url.searchParams.get('perPage'), 24, 1, 100);
    const sortParam = String(url.searchParams.get('sort') || 'RECOMMEND').toUpperCase();
    const sort = /^[A-Z_]{1,20}$/.test(sortParam) ? sortParam : 'RECOMMEND';

    return edgeCached(request, env, ctx, CACHE_TTL.browse, async () => {
      const data = await engine.browse(tabId, { page, perPage, sort });
      return jsonResponse(data, { env });
    });
  };
}

async function home({ request, env, ctx }) {
  return edgeCached(request, env, ctx, CACHE_TTL.home, async () => {
    const data = await engine.home();
    return jsonResponse(data, { env });
  });
}

async function demoIndex({ request, env }) {
  return serveAsset({ request, env, path: '/' });
}

async function demoAsset({ request, env, params }) {
  return serveAsset({ request, env, path: `/${params[0]}` });
}

/**
 * Serve the static UI through the ASSETS binding (Workers Static Assets /
 * Pages). Requests under /demo/ are rewritten to the root of the asset
 * directory, which is where the files actually live.
 */
async function serveAsset({ request, env, path: assetPath }) {
  const assets = env && env.ASSETS;
  if (!assets || typeof assets.fetch !== 'function') {
    throw new HttpError(404, 'Static assets are not configured');
  }

  const assetUrl = new URL(request.url);
  assetUrl.pathname = assetPath;
  assetUrl.search = '';
  const response = await assets.fetch(new Request(assetUrl.toString()));
  return withSecurityHeaders(response);
}

// --- Router ------------------------------------------------------------------

const ROUTES = [
  { method: 'GET', pattern: /^\/$/, handler: root },
  { method: 'GET', pattern: /^\/health$/, handler: health },
  { method: 'GET', pattern: /^\/search$/, handler: search },
  { method: 'GET', pattern: /^\/search\/suggest$/, handler: suggest },
  { method: 'GET', pattern: /^\/detail\/([^/]+)$/, handler: detail },
  { method: 'GET', pattern: /^\/episodes\/([^/]+)$/, handler: episodes },
  { method: 'GET', pattern: /^\/api\/stream\/([^/]+)$/, handler: streams },
  { method: 'GET', pattern: /^\/api\/stream\/([^/]+)\/captions$/, handler: captions },
  { method: 'GET', pattern: /^\/api\/proxy\/stream$/, handler: ({ request, env }) => proxyStream(request, env) },
  { method: 'GET', pattern: /^\/api\/proxy\/caption$/, handler: ({ request, env }) => proxyCaption(request, env) },
  { method: 'GET', pattern: /^\/movies$/, handler: browseHandler(2) },
  { method: 'GET', pattern: /^\/tv-series$/, handler: browseHandler(5) },
  { method: 'GET', pattern: /^\/home$/, handler: home },
  { method: 'GET', pattern: /^\/favicon\.ico$/, handler: ({ request, env }) => serveAsset({ request, env, path: '/favicon.ico' }) },
  { method: 'GET', pattern: /^\/demo$/, handler: () => redirect('/demo/') },
  { method: 'GET', pattern: /^\/demo\/$/, handler: demoIndex },
  { method: 'GET', pattern: /^\/demo\/(.+)$/, handler: demoAsset },
];

export async function handleRequest(request, env = {}, ctx = {}) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(env) });
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return errorResponse('Method not allowed', 405, env);
  }

  const lookupMethod = method === 'HEAD' ? 'GET' : method;

  try {
    for (const route of ROUTES) {
      if (route.method !== lookupMethod) continue;
      const match = url.pathname.match(route.pattern);
      if (!match) continue;
      return await route.handler({ request, url, env, ctx, params: match.slice(1) });
    }
    return errorResponse('Not found', 404, env);
  } catch (error) {
    if (error instanceof HttpError) {
      return errorResponse(error.message, error.status, env);
    }
    console.error(`[moviebox] ${method} ${url.pathname} failed:`, error?.stack || error);
    return errorResponse(error?.message || 'Internal server error', 500, env);
  }
}
