import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BOOTSTRAP_URL, NATIVE_API_BASE, NATIVE_API_BASES, WEB_DOMAINS } from '../src/constants.js';
import { HttpError } from '../src/http.js';
import { generateXTrSignature, MovieBoxEngine } from '../src/moviebox.js';
import { WEB_API_BASES, WebMovieBoxClient, webClientToken } from '../src/web.js';

function json(value, options = {}) {
  return new Response(JSON.stringify(value), { ...options, headers: { 'content-type': 'application/json', ...options.headers } });
}
function guest(token) {
  return json({}, { headers: { 'x-user': JSON.stringify({ token }) } });
}
const searchItem = {
  subjectId: '8906247916759695608',
  title: 'Avatar',
  subjectType: 1,
  releaseDate: '2009-12-18',
  detailPath: 'avatar-WLDIi21IUBa',
  cover: { url: 'https://cdn.example/avatar.jpg' },
};

test('native guest bootstrap falls back from a 404 legacy host and re-signs each candidate', async (t) => {
  const engine = new MovieBoxEngine();
  const calls = [];
  const chosen = NATIVE_API_BASES[2];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    calls.push({ url: rawUrl, options });
    if (rawUrl === BOOTSTRAP_URL) return new Response('gone', { status: 404 });
    if (url.pathname.endsWith('/tab/ranking-list')) {
      const timestamp = Number(options.headers['x-tr-signature'].split('|')[0]);
      assert.equal(options.headers['x-tr-signature'], generateXTrSignature('GET', 'application/json', 'application/json', rawUrl, null, timestamp));
      if (url.origin === chosen) return guest('native-token');
      return new Response('gone', { status: 404 });
    }
    if (url.pathname.endsWith('/tab-operating')) return new Response('no token', { status: 404 });
    assert.equal(url.origin, chosen);
    assert.equal(options.headers.authorization, 'Bearer native-token');
    return json({ code: 0, data: { items: [searchItem] } });
  });

  const results = await engine.search('Avatar');
  assert.equal(results[0].subject_id, searchItem.subjectId);
  assert.equal(results[0].detail_path, searchItem.detailPath);
  assert.equal(engine.nativeBase, chosen);
  assert.equal(calls[0].url, BOOTSTRAP_URL);
  assert.ok(calls.some((call) => call.url.startsWith(chosen)));
  assert.ok(!calls.some((call) => call.url.includes('/wefeed-h5api-bff/')));
});

test('native API retries a 404 on the other mobile hosts', async (t) => {
  const engine = new MovieBoxEngine();
  engine.bearerToken = 'native-token';
  const chosen = NATIVE_API_BASES[1];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    calls.push(url.origin);
    assert.equal(options.headers.authorization, 'Bearer native-token');
    if (url.origin === chosen) return json({ data: { items: [searchItem] } });
    return new Response('not found', { status: 404 });
  });
  const results = await engine.search('Avatar');
  assert.equal(results[0].title, 'Avatar');
  assert.equal(calls[0], NATIVE_API_BASE);
  assert.equal(engine.nativeBase, chosen);
});

test('native host failover uses its original token if another request refreshes the cache', async (t) => {
  const engine = new MovieBoxEngine();
  engine.bearerToken = 'request-token';
  const chosen = NATIVE_API_BASES[1];
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    sent.push({ host: url.origin, token: options.headers.authorization });
    if (url.origin === NATIVE_API_BASE) {
      engine.bearerToken = null; // a concurrent refresh invalidated the cache
      return new Response('not found', { status: 404 });
    }
    if (url.origin === chosen) return json({ code: 0, data: { items: [searchItem] } });
    return new Response('not found', { status: 404 });
  });
  assert.equal((await engine.search('Avatar'))[0].subject_id, searchItem.subjectId);
  assert.equal(sent.find((call) => call.host === chosen).token, 'Bearer request-token');
});

test('native API rejects an HTTP 200 error envelope and tries another mobile host', async (t) => {
  const engine = new MovieBoxEngine();
  engine.bearerToken = 'native-token';
  const chosen = NATIVE_API_BASES[1];
  t.mock.method(globalThis, 'fetch', async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.origin === NATIVE_API_BASE) return json({ code: 440, message: 'service unavailable' });
    if (url.origin === chosen) return json({ code: 0, data: { items: [searchItem] } });
    return new Response('not found', { status: 404 });
  });
  const results = await engine.search('Avatar');
  assert.equal(results[0].subject_id, searchItem.subjectId);
  assert.equal(engine.nativeBase, chosen);
});

test('all native bootstrap hosts can fail while H5 search succeeds with the same result fields', async (t) => {
  const engine = new MovieBoxEngine();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    calls.push({ url, options });
    if (!url.pathname.startsWith('/wefeed-h5api-bff/')) return new Response('unavailable', { status: 404 });
    assert.equal(url.origin, WEB_API_BASES[0]);
    if (url.pathname.endsWith('/subject/search-suggest')) {
      assert.equal(options.method, 'POST');
      const [seconds, hash] = options.headers['X-Client-Token'].split(',');
      assert.equal(seconds.length, 10);
      assert.equal(hash, createHash('md5').update(seconds.split('').reverse().join('')).digest('hex'));
      return guest('web-token');
    }
    assert.equal(url.pathname, '/wefeed-h5api-bff/subject/search');
    assert.equal(options.headers.Authorization, 'Bearer web-token');
    assert.deepEqual(JSON.parse(options.body), { keyword: 'Avatar', page: 2, perPage: 5, subjectType: 0 });
    return json({ code: 0, data: { items: [searchItem] } });
  });

  const results = await engine.search('Avatar', 2, 5);
  assert.deepEqual(results, [{
    subject_id: searchItem.subjectId,
    title: 'Avatar',
    type: 'Movie',
    subject_type: 1,
    release_date: '2009-12-18',
    imdb_rating: null,
    genre: null,
    cover: 'https://cdn.example/avatar.jpg',
    detail_path: searchItem.detailPath,
    language: null,
  }]);
  assert.ok(calls.some((call) => call.url.href === BOOTSTRAP_URL));
  assert.ok(calls.some((call) => call.url.pathname.endsWith('/subject/search')));
});

test('a failed native bootstrap briefly backs off without sharing in-flight requests', async (t) => {
  const engine = new MovieBoxEngine();
  let nativeCalls = 0;
  t.mock.method(globalThis, 'fetch', async (rawUrl) => {
    const url = new URL(rawUrl);
    if (!url.pathname.startsWith('/wefeed-h5api-bff/')) {
      nativeCalls += 1;
      return new Response('blocked', { status: 403 });
    }
    if (url.pathname.endsWith('/search-suggest')) return guest('web-token');
    return json({ code: 0, data: { items: [searchItem] } });
  });
  assert.equal((await engine.search('Avatar'))[0].title, 'Avatar');
  const firstSweepCalls = nativeCalls;
  assert.ok(firstSweepCalls > 1);
  assert.equal((await engine.search('Avatar'))[0].title, 'Avatar');
  assert.equal(nativeCalls, firstSweepCalls);
  engine.nativeBootstrapRetryAt = Date.now() - 1;
  assert.equal((await engine.search('Avatar'))[0].title, 'Avatar');
  assert.ok(nativeCalls > firstSweepCalls);
});

test('H5 token bootstrap and search fall through to a working mirror', async (t) => {
  const client = new WebMovieBoxClient();
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl) => {
    const url = new URL(rawUrl);
    seen.push(`${url.origin}${url.pathname}`);
    if (url.pathname.endsWith('/search-suggest')) {
      if (url.origin === WEB_API_BASES[0]) return json({ code: 0 }); // no x-user
      return guest('web-token');
    }
    if (url.origin === WEB_API_BASES[1]) return json({ code: 0, data: {} }); // invalid shape, not zero results
    return json({ code: 0, data: { items: [searchItem] } });
  });
  assert.deepEqual(await client.search('Avatar', 1, 20), [searchItem]);
  assert.ok(seen.includes(`${WEB_API_BASES[0]}/wefeed-h5api-bff/subject/search-suggest`));
  assert.ok(seen.includes(`${WEB_API_BASES[1]}/wefeed-h5api-bff/subject/search-suggest`));
  assert.ok(seen.includes(`${WEB_API_BASES[1]}/wefeed-h5api-bff/subject/search`));
  assert.equal(client.preferredBase, WEB_API_BASES[0]);
});

test('H5 search refreshes a rejected guest token once', async (t) => {
  const client = new WebMovieBoxClient();
  let boots = 0;
  let searches = 0;
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    if (url.pathname.endsWith('/search-suggest')) return guest(`token-${++boots}`);
    searches += 1;
    if (searches === 1) {
      assert.equal(options.headers.Authorization, 'Bearer token-1');
      return new Response('expired', { status: 401 });
    }
    assert.equal(options.headers.Authorization, 'Bearer token-2');
    return json({ code: 0, data: { items: [] } });
  });
  assert.deepEqual(await client.search('Avatar', 1, 20), []);
  assert.equal(boots, 2);
  assert.equal(searches, 2);
});

test('search suggestions skip a rate-limited H5 host and retain the existing response fields', async (t) => {
  const engine = new MovieBoxEngine();
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    seen.push(url.origin);
    assert.deepEqual(JSON.parse(options.body), { keyword: 'Avatar', perPage: 10 });
    assert.equal(options.headers.Authorization, '');
    if (url.origin === WEB_API_BASES[0]) return new Response('rate limited', { status: 429 });
    return json({ code: 0, data: { items: [
      { subject: { title: 'Avatar', detailPath: 'avatar-abc', subjectId: '123' } },
      { word: 'Avatar 2' },
    ] } }, { headers: { 'x-user': JSON.stringify({ token: 'web-token' }) } });
  });
  assert.deepEqual(await engine.searchSuggest('Avatar'), [
    { title: 'Avatar', slug: 'avatar-abc', subject_id: '123' },
    { title: 'Avatar 2', slug: null, subject_id: '' },
  ]);
  assert.deepEqual(seen, [WEB_API_BASES[0], WEB_API_BASES[1]]);
  assert.equal(engine.web.token, 'web-token');
});

test('browse and home keep their response shapes when the primary H5 host returns 429', async (t) => {
  const engine = new MovieBoxEngine();
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    seen.push([url.origin, url.pathname]);
    assert.equal(options.headers.Authorization, '');
    if (url.origin === WEB_API_BASES[0]) return new Response('rate limited', { status: 429 });
    if (url.pathname.endsWith('/subject/filter')) {
      const body = JSON.parse(options.body);
      assert.equal(body.tabId, 2);
      assert.equal(body.page, 2);
      assert.equal(body.perPage, 5);
      return json({ code: 0, data: { items: [searchItem], pager: { totalCount: 10 } } });
    }
    assert.equal(url.pathname, '/wefeed-h5api-bff/home');
    assert.equal(url.searchParams.get('host'), 'moviebox.ph');
    return json({ code: 0, data: { operatingList: [] } });
  });
  assert.deepEqual(await engine.browse(2, { page: 2, perPage: 5 }), {
    page: 2,
    per_page: 5,
    total: 10,
    items: [{ title: 'Avatar', subject_id: searchItem.subjectId, detail_path: searchItem.detailPath,
      cover: 'https://cdn.example/avatar.jpg', rating: null, year: '2009' }],
  });
  engine.web.preferredBase = null;
  assert.deepEqual(await engine.home(), { code: 0, data: { operatingList: [] } });
  assert.deepEqual(seen, [
    [WEB_API_BASES[0], '/wefeed-h5api-bff/subject/filter'],
    [WEB_API_BASES[1], '/wefeed-h5api-bff/subject/filter'],
    [WEB_API_BASES[0], '/wefeed-h5api-bff/home'],
    [WEB_API_BASES[1], '/wefeed-h5api-bff/home'],
  ]);
});

test('H5 detail fallback requires the search slug and checks subject identity', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(engine, 'apiRequest', async () => { throw new HttpError(502, 'mobile offline'); });
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    // The public detail endpoint can work even if guest authentication is
    // down. It should not make a preliminary search-suggest request.
    assert.equal(url.pathname, '/wefeed-h5api-bff/detail');
    assert.equal(options.headers.Authorization, '');
    assert.equal(url.searchParams.get('detailPath'), searchItem.detailPath);
    return json({ code: 0, data: { subject: { ...searchItem, description: 'Test description' } } });
  });
  const detail = await engine.getDetails(searchItem.subjectId, searchItem.detailPath);
  assert.equal(detail.title, 'Avatar');
  assert.equal(detail.detail_path, searchItem.detailPath);
  assert.equal(detail.description, 'Test description');
  await assert.rejects(engine.getDetails('wrong-id', searchItem.detailPath), (error) => error.status === 502);
  // A recent successful lookup makes an ID-only request work in this isolate.
  assert.equal((await engine.getDetails(searchItem.subjectId)).title, 'Avatar');
  engine.detailPaths.clear();
  await assert.rejects(engine.getDetails(searchItem.subjectId), (error) => error.status === 502 && /detail_path/.test(error.message));
});

test('public H5 detail obtains a guest token if the host requires authorization', async (t) => {
  const client = new WebMovieBoxClient();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    calls.push([url.pathname, options.headers.Authorization]);
    if (url.pathname.endsWith('/search-suggest')) return guest('web-token');
    if (!options.headers.Authorization) return new Response('auth required', { status: 401 });
    return json({ code: 0, data: { subject: searchItem } });
  });
  assert.deepEqual(await client.detail(searchItem.detailPath), searchItem);
  assert.deepEqual(calls, [
    ['/wefeed-h5api-bff/detail', ''],
    ['/wefeed-h5api-bff/subject/search-suggest', ''],
    ['/wefeed-h5api-bff/detail', 'Bearer web-token'],
  ]);
});

test('public H5 detail refreshes a cached token if the host rejects it', async (t) => {
  const client = new WebMovieBoxClient();
  client.token = 'expired-token';
  const headers = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    headers.push(options.headers.Authorization);
    if (url.pathname.endsWith('/search-suggest')) return guest('fresh-token');
    if (options.headers.Authorization !== 'Bearer fresh-token') return new Response('auth required', { status: 401 });
    return json({ code: 0, data: { subject: searchItem } });
  });
  assert.deepEqual(await client.detail(searchItem.detailPath), searchItem);
  assert.deepEqual(headers, ['', 'Bearer expired-token', '', 'Bearer fresh-token']);
});

test('web playback can probe streams when the native guest token is unavailable', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(engine, 'bootstrapToken', async () => { throw new HttpError(502, 'mobile offline'); });
  t.mock.method(engine.web, 'bootstrapToken', async () => 'web-token');
  let nativeCalled = false;
  t.mock.method(engine, 'apiRequest', async () => { nativeCalled = true; return {}; });
  t.mock.method(engine, 'fetchWebStreams', async (domain, { token, detailPath, signal }) => {
    assert.equal(token, 'web-token');
    assert.equal(detailPath, searchItem.detailPath);
    if (domain === WEB_DOMAINS[0]) return { streams: [{ url: 'https://cdn.example/avatar.mp4', quality_value: 720 }], seen: new Set(['https://cdn.example/avatar.mp4']) };
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  });
  const streams = await engine.getStreams(searchItem.subjectId, 0, 0, searchItem.detailPath);
  assert.equal(streams[0].url, 'https://cdn.example/avatar.mp4');
  assert.equal(nativeCalled, false);
});

test('web playback prefers its own cached H5 token over a mobile token', async (t) => {
  const engine = new MovieBoxEngine();
  engine.web.token = 'web-token';
  t.mock.method(engine, 'bootstrapToken', async () => 'native-token');
  t.mock.method(engine, 'apiRequest', async () => ({ data: { streams: [] } }));
  t.mock.method(engine, 'fetchWebStreams', async (domain, { token, signal }) => {
    assert.equal(token, 'web-token');
    if (domain === WEB_DOMAINS[0]) return { streams: [{ url: 'https://cdn.example/a.mp4' }], seen: new Set() };
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  });
  assert.equal((await engine.getStreams('123', 0, 0, 'avatar-slug'))[0].url, 'https://cdn.example/a.mp4');
});

test('web playback retries with an H5 token when a mobile token is rejected', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(engine, 'bootstrapToken', async () => 'native-token');
  t.mock.method(engine, 'apiRequest', async () => ({ data: { streams: [] } }));
  let boots = 0;
  t.mock.method(engine.web, 'bootstrapToken', async () => { boots += 1; return 'web-token'; });
  const used = [];
  t.mock.method(engine, 'fetchWebStreams', async (domain, { token, signal }) => {
    used.push(token);
    if (token === 'native-token') throw new HttpError(403, 'unauthorized');
    assert.equal(token, 'web-token');
    if (domain === WEB_DOMAINS[0]) return { streams: [{ url: 'https://cdn.example/a.mp4' }], seen: new Set() };
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  });
  assert.equal((await engine.getStreams('123', 0, 0, 'avatar-slug'))[0].url, 'https://cdn.example/a.mp4');
  assert.equal(boots, 1);
  assert.ok(used.includes('native-token'));
  assert.ok(used.includes('web-token'));
});

test('web playback refreshes a rejected H5 token only once', async (t) => {
  const engine = new MovieBoxEngine();
  engine.web.token = 'old-web-token';
  t.mock.method(engine, 'bootstrapToken', async () => { throw new HttpError(502, 'mobile offline'); });
  let refreshes = 0;
  t.mock.method(engine.web, 'bootstrapToken', async (force) => {
    assert.equal(force, true);
    refreshes += 1;
    return 'new-web-token';
  });
  t.mock.method(engine, 'fetchWebStreams', async (domain, { token, signal }) => {
    if (token === 'old-web-token') throw new HttpError(401, 'expired');
    assert.equal(token, 'new-web-token');
    if (domain === WEB_DOMAINS[0]) return { streams: [{ url: 'https://cdn.example/a.mp4' }], seen: new Set() };
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  });
  assert.equal((await engine.getStreams('123', 0, 0, 'avatar-slug'))[0].url, 'https://cdn.example/a.mp4');
  assert.equal(refreshes, 1);
});

test('H5 playback uses the public site origin when the API hostname is probed', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    assert.equal(url.origin, WEB_API_BASES[0]);
    assert.equal(url.searchParams.get('detailPath'), searchItem.detailPath);
    assert.equal(options.headers.Origin, WEB_API_BASES[1]);
    assert.match(options.headers.Referer, /^https:\/\/movieboxonline\.net\/movies\/avatar-WLDIi21IUBa\?/);
    assert.equal(options.headers.Authorization, 'Bearer web-token');
    return json({ code: 0, data: { streams: [{ url: 'https://cdn.example/a.mp4', resolutions: '720' }] } });
  });
  const result = await engine.fetchWebStreams(WEB_API_BASES[0], {
    subjectId: searchItem.subjectId, season: 0, episode: 0, detailPath: searchItem.detailPath, token: 'web-token',
  });
  assert.equal(result.streams[0].quality, '720p');
  assert.equal(result.streams[0].headers.Origin, WEB_API_BASES[1]);
});

test('when both backends fail search returns a clear 502, not a misleading empty result', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(globalThis, 'fetch', async () => new Response('not found', { status: 404 }));
  await assert.rejects(engine.search('Avatar'), (error) => error instanceof HttpError && error.status === 502 && /search is unavailable/.test(error.message));
});

test('H5 client tokens use seconds rather than mobile milliseconds', () => {
  const time = 1_700_000_123_456;
  const seconds = String(Math.floor(time / 1000));
  assert.equal(webClientToken(time), `${seconds},${createHash('md5').update(seconds.split('').reverse().join('')).digest('hex')}`);
});
