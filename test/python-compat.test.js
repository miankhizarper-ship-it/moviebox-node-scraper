import test from 'node:test';
import assert from 'node:assert/strict';
import { readJsonResponse } from '../src/http.js';
import { buildCanonicalString, generateXTrSignature, MovieBoxEngine } from '../src/moviebox.js';
import { extractSearchSubjects, SEARCH_PAGE_ORIGINS } from '../src/ssr.js';
import { WEB_DOMAINS } from '../src/constants.js';

const json = (value, options = {}) => new Response(JSON.stringify(value), {
  ...options,
  headers: { 'content-type': 'application/json', ...options.headers },
});
const subjectId = '8906247916759695608';
const detailPath = 'avatar-WLDIi21IUBa';

function searchPage() {
  // Nuxt/devalue table: object properties are indices, not literal values.
  const table = [
    ['ShallowReactive', 1],
    { items: 2 },
    [3, 3, 11],
    { subjectId: 4, title: 5, detailPath: 6, subjectType: 7, cover: 8, releaseDate: 10 },
    subjectId, 'Avatar', detailPath, 1,
    { url: 9 }, 'https://cdn.example/avatar.jpg', '2009-12-18',
    { subjectId: 12, title: 13, detailPath: 14, subjectType: 7 },
    '987', 'Unrelated recommendation', 'unrelated-abc',
  ];
  return `<html><script type="application/json" id='__NUXT_DATA__'>${JSON.stringify(table)}</script></html>`;
}

test('canonical signing matches Python for duplicate, mixed-case and equals-containing query parameters', () => {
  const url = 'https://api3.aoneroom.com/path?b=two=three&A=one&a=1=2&B=&a=last&novalue';
  const body = '{"keyword":"Avatar","page":1}';
  const timestamp = 1700000000123;
  // Golden values generated with the uploaded Python implementation's stdlib algorithm.
  const canonical = 'POST\napplication/json\napplication/json\n29\n1700000000123\n3c029a5104f718cbd31385f9ba2b89d9\n/path?A=one&B=&a=1=2&a=last&b=two=three&novalue=';
  assert.equal(buildCanonicalString('POST', 'application/json', 'application/json', url, body, timestamp), canonical);
  assert.equal(generateXTrSignature('POST', 'application/json', 'application/json', url, body, timestamp), '1700000000123|2|OvNPQtXXRAR6pcowQzVbug==');
});

test('upstream JSON keeps Python-sized numeric IDs exact without changing safe numbers or strings', async () => {
  const raw = '{"subjectId":8906247916759695608,"nested":{"streamId":9007199254740993},"small":9007199254740991,"rating":7.9,"text":"12345678901234567890"}';
  assert.deepEqual(await readJsonResponse(new Response(raw)), {
    subjectId, nested: { streamId: '9007199254740993' }, small: 9007199254740991,
    rating: 7.9, text: '12345678901234567890',
  });
});

test('native search, detail, seasons, streams and both caption endpoints preserve Python fields', async (t) => {
  const engine = new MovieBoxEngine();
  engine.web.token = 'web';
  t.mock.method(engine, 'bootstrapToken', async () => 'mobile');
  t.mock.method(engine, 'fetchWebStreams', async () => { throw new Error('web offline'); });
  t.mock.method(engine, 'apiRequest', async (_method, path) => {
    if (path.includes('/subject-api/search')) return { data: { items: [{ subject: {
      subjectId, title: 'Avatar', subjectType: 1, detailPath, cover: { url: 'https://cdn.example/poster.jpg' },
    } }] } };
    if (path.includes('/subject-api/get?')) return { data: {
      subjectId, title: 'Avatar', subjectType: 1, detailUrl: `https://moviebox.ph/movies/${detailPath}`,
      dubs: [{ subjectId: '101', lanName: 'Hindi', language: 'hi' }],
    } };
    if (path.includes('/season-info')) return { data: { seasons: [{ se: 2, maxEp: 8, resolutions: [720, 1080] }] } };
    if (path.includes('/play-info')) return { data: { streams: [
      { id: '998', url: 'https://cdn.example/movie.mp4', resolutions: 1080, size: 1048576, duration: 50 },
    ] } };
    if (path.includes('/get-stream-captions')) return { data: { captions: [
      { id: '1', lanName: 'English', lan: 'en', url: 'https://cdn.example/en.srt' },
    ] } };
    if (path.includes('/get-ext-captions')) return { data: { extCaptions: [
      { id: '1', lanName: 'English', lan: 'en', url: 'https://cdn.example/en.srt' },
      { id: '2', language: 'Urdu', lan: 'ur', size: 50, url: 'https://cdn.example/ur.srt' },
    ] } };
    throw new Error(`Unexpected native path ${path}`);
  });

  assert.deepEqual(await engine.search('Avatar'), [{
    subject_id: subjectId, title: 'Avatar', type: 'Movie', subject_type: 1,
    release_date: null, imdb_rating: null, genre: null, cover: 'https://cdn.example/poster.jpg',
    detail_path: detailPath, language: null,
  }]);
  const detail = await engine.getDetails(subjectId);
  assert.equal(detail.detail_path, detailPath);
  assert.equal(detail.description, null);
  assert.deepEqual(detail.dubs, [{ subject_id: '101', lang_name: 'Hindi', language: 'hi' }]);
  assert.deepEqual(await engine.getEpisodes(subjectId), [{ season: 2, episode_count: 8, resolutions: [720, 1080] }]);
  const [stream] = await engine.getStreams(subjectId, 2, 3, detailPath);
  assert.equal(stream.id, '998');
  assert.equal(stream.quality, '1080p');
  assert.equal(stream.size_mb, 1);
  assert.equal(stream.duration_sec, 50);
  assert.deepEqual(await engine.getSubtitles(subjectId, null, 2, 3), [
    { id: '1', language: 'English', code: 'en', url: 'https://cdn.example/en.srt', size: null },
    { id: '2', language: 'Urdu', code: 'ur', url: 'https://cdn.example/ur.srt', size: 50 },
  ]);
});

test('Nuxt fallback extracts real IDs and filters duplicates and unrelated recommendations', () => {
  assert.deepEqual(extractSearchSubjects(searchPage(), 'Avatar'), [{
    subjectId, title: 'Avatar', subjectType: 1, detailPath,
    releaseDate: '2009-12-18', imdbRatingValue: null, genre: null, language: null,
    cover: { url: 'https://cdn.example/avatar.jpg' },
  }]);
  assert.deepEqual(extractSearchSubjects('<html>no data</html>', 'Avatar'), []);
  assert.deepEqual(extractSearchSubjects('<script id="__NUXT_DATA__">[invalid]</script>', 'Avatar'), []);
  assert.deepEqual(extractSearchSubjects(searchPage(), 'no matching title'), []);
});

test('search uses the website fallback only after both APIs fail, without faking later pages', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(engine, 'apiRequest', async () => { throw new Error('mobile down'); });
  t.mock.method(engine.web, 'search', async () => { throw new Error('web down'); });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    calls.push(rawUrl);
    const url = new URL(rawUrl);
    assert.equal(url.origin, SEARCH_PAGE_ORIGINS[0]);
    assert.equal(url.pathname, '/search-result');
    assert.equal(url.searchParams.get('keyword'), 'Avatar');
    assert.equal(options.redirect, 'manual');
    return new Response(searchPage(), { headers: { 'content-type': 'text/html' } });
  });
  const results = await engine.search('Avatar', 1, 5);
  assert.equal(results.length, 1);
  assert.equal(results[0].subject_id, subjectId);
  assert.equal(results[0].detail_path, detailPath);
  assert.equal(engine.knownDetailPath(subjectId), detailPath);
  await assert.rejects(engine.search('Avatar', 2, 5), (error) => error.status === 502);
  assert.equal(calls.length, 1);
});

test('H5 season fallback uses resource.seasons, verifies subject ID and supports a remembered slug', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(engine, 'apiRequest', async () => { throw new Error('mobile down'); });
  t.mock.method(globalThis, 'fetch', async (rawUrl) => {
    const url = new URL(rawUrl);
    assert.equal(url.pathname, '/wefeed-h5api-bff/detail');
    return json({ code: 0, data: {
      subject: { subjectId, subjectType: 2, title: 'Series', detailPath, dubs: [{ subjectId: '2', lanName: 'Hindi', lanCode: 'hi' }] },
      resource: { seasons: [{ se: 1, maxEp: 7, resolutions: [{ resolution: 720, epNum: 7 }] }] },
    } });
  });
  const detail = await engine.getDetails(subjectId, detailPath);
  assert.equal(detail.dubs[0].language, 'hi');
  assert.deepEqual(await engine.getEpisodes(subjectId), [{ season: 1, episode_count: 7, resolutions: [{ resolution: 720, epNum: 7 }] }]);
  await assert.rejects(engine.getEpisodes('wrong', detailPath), (error) => error.status === 502);
  engine.detailPaths.clear();
  await assert.rejects(engine.getEpisodes(subjectId), (error) => error.status === 502 && /detail_path/.test(error.message));
});

test('H5 caption fallback resolves a stream ID and preserves a large numeric ID', async (t) => {
  const engine = new MovieBoxEngine();
  engine.web.token = 'web-token';
  t.mock.method(engine, 'bootstrapToken', async () => { throw new Error('mobile down'); });
  t.mock.method(engine, 'apiRequest', async () => { throw new Error('mobile down'); });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    calls.push(url.pathname);
    if (url.pathname.endsWith('/subject/play')) {
      assert.equal(url.searchParams.get('se'), '2');
      assert.equal(url.searchParams.get('ep'), '3');
      if (url.origin !== 'https://movieboxonline.net') return new Response('blocked', { status: 403 });
      return new Response('{"code":0,"data":{"streams":[{"id":9007199254740993,"url":"https://cdn.example/movie.mp4","format":"MP4","resolutions":720}]}}');
    }
    if (url.pathname.endsWith('/subject/caption')) {
      assert.equal(url.searchParams.get('id'), '9007199254740993');
      assert.equal(url.searchParams.get('subjectId'), subjectId);
      assert.equal(url.searchParams.get('detailPath'), detailPath);
      assert.equal(url.searchParams.get('format'), 'MP4');
      assert.match(options.headers.Referer, /\/play\/avatar-WLDIi21IUBa$/);
      return json({ code: 0, data: { captions: [
        { id: '5', lanName: 'Urdu', lan: 'ur', url: 'https://cdn.example/ur.srt', size: 123 },
        { id: '5', lanName: 'Urdu', lan: 'ur', url: 'https://cdn.example/ur.srt' },
      ] } });
    }
    throw new Error(`Unexpected path: ${url.pathname}`);
  });
  assert.deepEqual(await engine.getSubtitles(subjectId, null, 2, 3, detailPath), [
    { id: '5', language: 'Urdu', code: 'ur', url: 'https://cdn.example/ur.srt', size: 123 },
  ]);
  assert.ok(calls.includes('/wefeed-h5api-bff/subject/play'));
  assert.ok(calls.includes('/wefeed-h5api-bff/subject/caption'));
});

test('H5 captions use an explicit stream ID without probing playback again', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(engine, 'apiRequest', async () => { throw new Error('mobile down'); });
  t.mock.method(engine, 'getStreams', async () => { throw new Error('unexpected playback probe'); });
  t.mock.method(engine.web, 'captions', async (id, streamId, path, format) => {
    assert.deepEqual([id, streamId, path, format], [subjectId, '77', detailPath, 'DASH']);
    return [{ id: '1', language: 'English', url: 'https://cdn.example/sub.srt' }];
  });
  const captions = await engine.getSubtitles(subjectId, '77', 0, 0, detailPath, 'DASH');
  assert.equal(captions[0].language, 'English');
});

test('web playback can fall back to site downloads without offering VIP-locked rows', async (t) => {
  const engine = new MovieBoxEngine();
  engine.web.token = 'web-token';
  t.mock.method(engine, 'bootstrapToken', async () => { throw new Error('mobile down'); });
  const downloadOrigins = [];
  t.mock.method(globalThis, 'fetch', async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.pathname.endsWith('/subject/play')) return json({ code: 0, data: { streams: [] } });
    if (url.pathname.endsWith('/subject/download')) {
      downloadOrigins.push(url.origin);
      if (url.origin !== WEB_DOMAINS[2]) return new Response('not found', { status: 404 });
      return json({ code: 0, data: { downloads: [
        { id: 'vip', url: 'https://cdn.example/locked.mp4', resolution: 1080, vipLocked: true },
        { id: 'free', url: 'https://cdn.example/free.mp4', resolution: 480, vipLocked: false },
      ] } });
    }
    throw new Error(`Unexpected path ${url.pathname}`);
  });
  const streams = await engine.getStreams(subjectId, 0, 0, detailPath);
  assert.deepEqual(streams.map((item) => [item.id, item.quality, item.url]), [['free', '480p', 'https://cdn.example/free.mp4']]);
  assert.ok(!downloadOrigins.includes('https://h5-api.aoneroom.com'));
});

test('playback and caption outages are not reported as successful empty results', async (t) => {
  const engine = new MovieBoxEngine();
  engine.web.token = 'web-token';
  t.mock.method(engine, 'bootstrapToken', async () => { throw new Error('mobile down'); });
  t.mock.method(engine, 'apiRequest', async () => { throw new Error('mobile down'); });
  t.mock.method(globalThis, 'fetch', async () => new Response('blocked', { status: 503 }));
  await assert.rejects(engine.getStreams(subjectId, 0, 0, detailPath), (error) => error.status === 502);
  await assert.rejects(engine.getSubtitles(subjectId, '77', 0, 0, detailPath), (error) => error.status === 502);
});

test('valid empty playback and caption responses remain successful empty arrays', async (t) => {
  const engine = new MovieBoxEngine();
  engine.web.token = 'web-token';
  t.mock.method(engine, 'bootstrapToken', async () => { throw new Error('mobile down'); });
  t.mock.method(engine, 'apiRequest', async () => { throw new Error('mobile down'); });
  t.mock.method(globalThis, 'fetch', async (rawUrl) => {
    const path = new URL(rawUrl).pathname;
    if (path.endsWith('/subject/download')) return json({ code: 0, data: { downloads: [] } });
    return json({ code: 0, data: { streams: [] } });
  });
  assert.deepEqual(await engine.getStreams(subjectId, 0, 0, detailPath), []);
  assert.deepEqual(await engine.getSubtitles(subjectId, null, 0, 0, detailPath), []);
});

test('the slug cache is bounded, expires, and ignores invalid paths', () => {
  const engine = new MovieBoxEngine();
  engine.rememberDetailPath('123', 'bad slug');
  assert.equal(engine.knownDetailPath('123'), null);
  for (let i = 0; i < 501; i += 1) engine.rememberDetailPath(String(i), `title-${i}`);
  assert.equal(engine.detailPaths.size, 500);
  assert.equal(engine.knownDetailPath('0'), null);
  assert.equal(engine.knownDetailPath('500'), 'title-500');
  engine.detailPaths.get('500').expiresAt = Date.now() - 1;
  assert.equal(engine.knownDetailPath('500'), null);
});

test('native responses adopt rotated tokens without overwriting a concurrent refresh', async (t) => {
  const engine = new MovieBoxEngine();
  engine.bearerToken = 'old';
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls += 1;
    if (calls === 1) {
      assert.equal(options.headers.authorization, 'Bearer old');
      return json({ code: 0, data: { items: [] } }, { headers: { 'x-user': JSON.stringify({ token: 'rotated' }) } });
    }
    assert.equal(options.headers.authorization, 'Bearer rotated');
    engine.bearerToken = 'newer-concurrent-token';
    return json({ code: 0, data: { items: [] } }, { headers: { 'x-user': JSON.stringify({ token: 'stale-response-token' }) } });
  });
  await engine.search('Avatar');
  assert.equal(engine.bearerToken, 'rotated');
  await engine.search('Avatar');
  assert.equal(engine.bearerToken, 'newer-concurrent-token');
});

test('empty native caption objects remain compatible with the Python scraper', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(engine, 'apiRequest', async () => ({ code: 0, data: {} }));
  assert.deepEqual(await engine.getSubtitles(subjectId, '77'), []);
});

test('a malformed download envelope is not mistaken for a confirmed empty result', async (t) => {
  const engine = new MovieBoxEngine();
  engine.web.token = 'web-token';
  t.mock.method(engine, 'bootstrapToken', async () => { throw new Error('mobile down'); });
  t.mock.method(globalThis, 'fetch', async (rawUrl) => {
    const path = new URL(rawUrl).pathname;
    if (path.endsWith('/subject/download')) return json({ code: 0, data: { unexpected: 'shape' } });
    return new Response('unavailable', { status: 503 });
  });
  await assert.rejects(engine.getStreams(subjectId, 0, 0, detailPath), (error) => error.status === 502);
});

test('a slightly slower MP4 mirror is preferred over a manifest-only response', async (t) => {
  const engine = new MovieBoxEngine();
  engine.web.token = 'web-token';
  t.mock.method(engine, 'bootstrapToken', async () => { throw new Error('mobile down'); });
  t.mock.method(engine, 'fetchWebStreams', async (domain) => {
    if (domain === WEB_DOMAINS[0]) return { streams: [{ url: 'https://cdn.example/a.mpd', format: 'DASH' }], seen: new Set(['https://cdn.example/a.mpd']) };
    if (domain === WEB_DOMAINS[1]) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { streams: [{ url: 'https://cdn.example/a.mp4', format: 'MP4' }], seen: new Set(['https://cdn.example/a.mp4']) };
    }
    throw new Error('mirror unavailable');
  });
  const streams = await engine.getStreams(subjectId, 0, 0, detailPath);
  assert.equal(streams[0].url, 'https://cdn.example/a.mp4');
});

test('sparse H5 episode availability is reported without changing episode_count', async () => {
  const { parseAvailableEpisodes } = await import('../src/moviebox.js');
  assert.deepEqual(parseAvailableEpisodes('1,2,4,5,6,7'), [1, 2, 4, 5, 6, 7]);
  assert.deepEqual(parseAvailableEpisodes(''), []);
  assert.deepEqual(parseAvailableEpisodes('7,7,abc,-1,0,3'), [3, 7]);
  assert.deepEqual(parseAvailableEpisodes(null), []);

  const engine = new MovieBoxEngine();
  const original = engine.apiRequest;
  engine.apiRequest = async () => { throw new Error('mobile down'); };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => json({ code: 0, data: {
    subject: { subjectId, subjectType: 2, title: 'Breaking Bad', detailPath },
    resource: { seasons: [
      { se: 1, maxEp: 7, allEp: '1,2,4,5,6,7' },
      { se: 2, maxEp: 13, allEp: '' },
    ] },
  } });
  try {
    const seasons = await engine.getEpisodes(subjectId, detailPath);
    assert.equal(seasons[0].episode_count, 7);
    assert.deepEqual(seasons[0].available_episodes, [1, 2, 4, 5, 6, 7]);
    assert.equal(seasons[1].episode_count, 13);
    assert.equal('available_episodes' in seasons[1], false);
  } finally {
    globalThis.fetch = realFetch;
    engine.apiRequest = original;
  }
});
