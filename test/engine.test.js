import test from 'node:test';
import assert from 'node:assert/strict';
import { BOOTSTRAP_URL, WEB_DOMAINS } from '../src/constants.js';
import { fetchWithTimeout, HttpError, readJsonResponse, readTextWithLimits } from '../src/http.js';
import { MovieBoxEngine } from '../src/moviebox.js';

function json(value, options = {}) {
  return new Response(JSON.stringify(value), { ...options, headers: { 'content-type': 'application/json', ...options.headers } });
}

test('bootstraps lazily and keeps the existing search response shape and request signature headers', async (t) => {
  const engine = new MovieBoxEngine();
  assert.equal(engine.deviceId, null);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    if (url === BOOTSTRAP_URL) return json({}, { headers: { 'x-user': JSON.stringify({ token: 'token-123' }) } });
    return json({ data: { items: [{ subject: {
      subjectId: '123', title: 'Title', subjectType: 1, releaseDate: '2020-01-01',
      imdbRatingValue: 7.5, genre: 'Action', cover: { url: 'https://cdn.example/a.jpg' },
      detailPath: 'title', language: 'en',
    } }] } });
  });

  const results = await engine.search('Title', 2, 5);
  assert.deepEqual(results, [{
    subject_id: '123', title: 'Title', type: 'Movie', subject_type: 1, release_date: '2020-01-01',
    imdb_rating: 7.5, genre: 'Action', cover: 'https://cdn.example/a.jpg', detail_path: 'title', language: 'en',
  }]);
  assert.match(engine.deviceId, /^[a-f0-9]{32}$/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.headers.authorization, 'Bearer token-123');
  assert.match(calls[1].options.headers['x-client-token'], /^\d+,[a-f0-9]{32}$/);
  assert.match(calls[1].options.headers['x-tr-signature'], /^\d+\|2\|.+=$/);
  assert.deepEqual(JSON.parse(calls[1].options.body), { keyword: 'Title', page: 2, perPage: 5 });
  await engine.search('Again');
  assert.equal(calls.filter((call) => call.url === BOOTSTRAP_URL).length, 1);
});

test('retries authentication once after a 401/441 response', async (t) => {
  const engine = new MovieBoxEngine();
  let boots = 0;
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === BOOTSTRAP_URL) {
      boots += 1;
      return json({}, { headers: { 'x-user': JSON.stringify({ token: `token-${boots}` }) } });
    }
    requests += 1;
    if (requests === 1) return new Response('unauthorized', { status: 441 });
    assert.equal(options.headers.authorization, 'Bearer token-2');
    return json({ data: { items: [] } });
  });
  assert.deepEqual(await engine.search('Title'), []);
  assert.equal(boots, 2);
  assert.equal(requests, 2);
});

test('parallel stream probes take the first useful mirror and cancel the rest', async (t) => {
  const engine = new MovieBoxEngine();
  t.mock.method(engine, 'bootstrapToken', async () => 'token');
  t.mock.method(engine, 'getDetails', async () => ({ detail_path: 'sample' }));
  let aborted = 0;
  t.mock.method(engine, 'fetchWebStreams', async (domain, { signal }) => {
    if (domain === WEB_DOMAINS[2]) {
      return { streams: [{ url: 'https://cdn.example/winner.mp4', quality_value: 720 }], seen: new Set(['https://cdn.example/winner.mp4']) };
    }
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { aborted += 1; reject(new Error('cancelled')); }, { once: true });
    });
  });
  t.mock.method(engine, 'apiRequest', async () => ({ data: { streams: [
    { url: 'https://cdn.example/winner.mp4', resolutions: '720' },
    { url: 'https://cdn.example/native.mp4', resolutions: '1080', size: 1048576 },
  ] } }));

  const streams = await engine.getStreams('123');
  assert.equal(aborted, WEB_DOMAINS.length - 1);
  assert.deepEqual(streams.map((item) => item.url), ['https://cdn.example/native.mp4', 'https://cdn.example/winner.mp4']);
  assert.equal(streams[0].size_mb, 1);
});

test('timeout ends at headers but external abort remains connected to a stream', async (t) => {
  let signal;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    signal = options.signal;
    return new Response('body');
  });
  const caller = new AbortController();
  const response = await fetchWithTimeout('https://cdn.example', { signal: caller.signal }, 100);
  assert.equal(response.status, 200);
  caller.abort();
  assert.equal(signal.aborted, true);
});

test('timeouts and connection failures become upstream HTTP errors', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
  await assert.rejects(fetchWithTimeout('https://cdn.example', {}, 10), (error) => error instanceof HttpError && error.status === 504);
});

test('JSON and caption body reads are bounded even if headers arrive immediately', async () => {
  let cancelled = false;
  const stalled = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(
    readTextWithLimits(new Response(stalled), { timeoutMs: 10 }),
    (error) => error instanceof HttpError && error.status === 504,
  );
  assert.equal(cancelled, true);
  await assert.rejects(readJsonResponse(new Response('not JSON')), (error) => error instanceof HttpError && error.status === 502);
  assert.deepEqual(await readJsonResponse(new Response('not JSON'), { allowInvalid: true }), {});
});
