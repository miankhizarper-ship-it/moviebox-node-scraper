import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/app.js';
import { edgeCached } from '../src/cache.js';
import { engine } from '../src/moviebox.js';

const req = (path, options) => new Request(`https://example.test${path}`, options);
const env = { CORS_ORIGIN: 'https://frontend.example', PROXY_SECRET: 'test-only-secret' };

test('health, preflight, redirects, invalid requests, and static assets', async () => {
  let response = await handleRequest(req('/health'), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: 'moviebox-scraper' });
  assert.equal(response.headers.get('access-control-allow-origin'), env.CORS_ORIGIN);

  response = await handleRequest(req('/search', { method: 'OPTIONS' }), env);
  assert.equal(response.status, 204);
  assert.match(response.headers.get('access-control-allow-headers'), /Range/);

  response = await handleRequest(req('/'), env);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/demo/');
  assert.equal((await handleRequest(req('/search'), env)).status, 400);
  assert.equal((await handleRequest(req('/detail/%3Cscript%3E'), env)).status, 400);
  assert.equal((await handleRequest(req('/detail/123?detail_path=bad%20path'), env)).status, 400);
  assert.equal((await handleRequest(req('/unknown'), env)).status, 404);
  assert.equal((await handleRequest(req('/search', { method: 'POST' }), env)).status, 405);

  let assetPath;
  const assets = { fetch: async (request) => { assetPath = new URL(request.url).pathname; return new Response('demo'); } };
  response = await handleRequest(req('/demo/'), { ASSETS: assets });
  assert.equal(await response.text(), 'demo');
  assert.equal(assetPath, '/');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  await handleRequest(req('/demo/script.js'), { ASSETS: assets });
  assert.equal(assetPath, '/script.js');
  await handleRequest(req('/favicon.ico'), { ASSETS: assets });
  assert.equal(assetPath, '/favicon.ico');
});

test('preserves existing API routes and response fields', async (t) => {
  let searchArgs;
  t.mock.method(engine, 'search', async (...args) => { searchArgs = args; return [{ subject_id: '123', title: 'Title' }]; });
  t.mock.method(engine, 'searchSuggest', async () => [{ title: 'Title', subject_id: '123', slug: 'title' }]);
  let detailArgs;
  t.mock.method(engine, 'getDetails', async (...args) => { detailArgs = args; return { subject_id: args[0], title: 'Title', type: 'Movie' }; });
  let episodeArgs;
  t.mock.method(engine, 'getEpisodes', async (...args) => { episodeArgs = args; return [{ season: 1, episode_count: 3, resolutions: [] }]; });
  let streamArgs;
  t.mock.method(engine, 'getStreams', async (...args) => { streamArgs = args; return [{ url: 'https://cdn.example/movie.mp4', format: 'MP4', quality: '720p', source: 'web', headers: { Referer: 'https://movieboxonline.net/movies/title-abc', Origin: 'https://movieboxonline.net' } }]; });
  let captionArgs;
  t.mock.method(engine, 'getSubtitles', async (...args) => { captionArgs = args; return [{ url: 'https://cdn.example/subtitle.srt', language: 'English', code: 'en' }]; });
  t.mock.method(engine, 'browse', async (tabId, options) => ({ page: options.page, per_page: options.perPage, total: 1, items: [{ subject_id: String(tabId) }] }));
  t.mock.method(engine, 'home', async () => ({ data: { banners: [] } }));

  let response = await handleRequest(req('/search?q=Test&page=2&perPage=3'), env);
  assert.deepEqual(await response.json(), { query: 'Test', page: 2, results: [{ subject_id: '123', title: 'Title' }] });
  assert.deepEqual(searchArgs, ['Test', 2, 3]);
  assert.deepEqual(await (await handleRequest(req('/search/suggest?q=Test'), env)).json(), { suggestions: [{ title: 'Title', subject_id: '123', slug: 'title' }] });
  assert.deepEqual(await (await handleRequest(req('/detail/123?detail_path=title-abc'), env)).json(), { subject_id: '123', title: 'Title', type: 'Movie' });
  assert.deepEqual(detailArgs, ['123', 'title-abc']);
  assert.deepEqual(await (await handleRequest(req('/detail/123'), env)).json(), { subject_id: '123', title: 'Title', type: 'Movie' });
  assert.deepEqual(detailArgs, ['123', null]);
  assert.deepEqual(await (await handleRequest(req('/episodes/123'), env)).json(), { subject_id: '123', seasons: [{ season: 1, episode_count: 3, resolutions: [] }] });
  assert.deepEqual(episodeArgs, ['123', null]);
  await handleRequest(req('/episodes/123?detail_path=title-abc'), env);
  assert.deepEqual(episodeArgs, ['123', 'title-abc']);

  response = await handleRequest(req('/api/stream/123?se=1&ep=2&detail_path=title-abc'), env);
  assert.deepEqual(streamArgs, ['123', 1, 2, 'title-abc']);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const streams = await response.json();
  assert.deepEqual({ id: streams.subject_id, season: streams.season, episode: streams.episode, count: streams.count }, { id: '123', season: 1, episode: 2, count: 1 });
  assert.equal(streams.streams[0].url, 'https://cdn.example/movie.mp4');
  assert.match(streams.streams[0].proxy_url, /^\/api\/proxy\/stream\?url=/);
  assert.match(streams.streams[0].proxy_url, /&exp=\d+&sig=[a-f0-9]{32}$/);
  const signedStream = new URL(streams.streams[0].proxy_url, 'https://example.test');
  assert.equal(signedStream.searchParams.get('ref'), 'https://movieboxonline.net/movies/title-abc');
  assert.equal(signedStream.searchParams.get('origin'), 'https://movieboxonline.net');

  response = await handleRequest(req('/api/stream/123/captions?se=1&ep=2&stream_id=456&detail_path=title-abc&format=dash'), env);
  assert.deepEqual(captionArgs, ['123', '456', 1, 2, 'title-abc', 'DASH']);
  const captions = await response.json();
  assert.equal(captions.count, 1);
  assert.equal(captions.captions[0].url, 'https://cdn.example/subtitle.srt');
  assert.match(captions.captions[0].proxy_url, /^\/api\/proxy\/caption\?/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await handleRequest(req('/api/stream/123/captions?format=bad'), env)).status, 400);
  assert.equal((await handleRequest(req('/episodes/123?detail_path=bad%20path'), env)).status, 400);

  assert.equal((await (await handleRequest(req('/movies'), env)).json()).items[0].subject_id, '2');
  assert.equal((await (await handleRequest(req('/tv-series'), env)).json()).items[0].subject_id, '5');
  assert.deepEqual(await (await handleRequest(req('/home'), env)).json(), { data: { banners: [] } });
});

test('edge cache stores only successful GET responses and marks hits', async () => {
  const oldCaches = globalThis.caches;
  const store = new Map();
  globalThis.caches = { default: {
    async match(request) { return store.get(request.url)?.clone(); },
    async put(request, response) { store.set(request.url, response.clone()); },
  } };
  let calls = 0;
  try {
    const produce = () => { calls += 1; return new Response(JSON.stringify({ calls }), { headers: { 'content-type': 'application/json' } }); };
    const first = await edgeCached(req('/cache'), {}, {}, 30, produce);
    assert.equal(first.headers.get('x-edge-cache'), 'MISS');
    assert.equal(first.headers.get('cache-control'), 'public, max-age=30');
    assert.deepEqual(await first.json(), { calls: 1 });
    const second = await edgeCached(req('/cache'), {}, {}, 30, produce);
    assert.equal(second.headers.get('x-edge-cache'), 'HIT');
    assert.deepEqual(await second.json(), { calls: 1 });
    assert.equal(calls, 1);

    const failure = () => new Response('bad', { status: 502 });
    await edgeCached(req('/failure'), {}, {}, 30, failure);
    assert.equal(store.has('https://example.test/failure'), false);
    await edgeCached(req('/cache'), { DISABLE_EDGE_CACHE: '1' }, {}, 30, produce);
    assert.equal(calls, 2);
  } finally {
    if (oldCaches === undefined) delete globalThis.caches;
    else globalThis.caches = oldCaches;
  }
});
