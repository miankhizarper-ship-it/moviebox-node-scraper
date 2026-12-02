import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/app.js';
import { buildProxyUrl, toWebVtt, validateProxyTarget } from '../src/proxy.js';

const secretEnv = { PROXY_SECRET: 'test-only-random-secret' };
const allowedEnv = { ALLOWED_PROXY_HOSTS: 'cdn.example, *.media.example' };
const request = (path, options) => new Request(`https://site.example${path}`, options);

async function proxyRequest(endpoint, target, env = secretEnv, options) {
  return handleRequest(request(await buildProxyUrl(env, endpoint, target), options), env);
}

test('proxy is disabled by default and rejects unsafe targets', async () => {
  let response = await handleRequest(request('/api/proxy/stream?url=https%3A%2F%2Fcdn.example%2Fa.mp4'));
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /configure PROXY_SECRET/);

  for (const target of [
    'http://cdn.example/movie.mp4', 'https://127.1/a', 'https://0x7f000001/a',
    'https://[::1]/a', 'https://10.0.0.1/a', 'https://localhost./a',
    'https://router.local./a', 'https://internal/a', 'https://cdn.example:8443/a',
    'https://user:pass@cdn.example/a',
  ]) {
    assert.throws(() => validateProxyTarget(target, secretEnv), undefined, target);
  }
  assert.equal(validateProxyTarget('https://sub.media.example/a', allowedEnv).hostname, 'sub.media.example');
  assert.throws(() => validateProxyTarget('https://cdn.example.evil.test/a', allowedEnv), /ALLOWED_PROXY_HOSTS/);
});

test('signed proxy rejects missing, altered, expired and cross-endpoint signatures', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls += 1; return new Response('ok'); });
  const link = await buildProxyUrl(secretEnv, '/api/proxy/stream', 'https://cdn.example/movie.mp4');
  let response = await handleRequest(request(link), secretEnv);
  assert.equal(response.status, 200);
  assert.equal(calls, 1);

  const tampered = new URL(link, 'https://site.example');
  tampered.searchParams.set('url', 'https://cdn.example/different.mp4');
  assert.equal((await handleRequest(new Request(tampered), secretEnv)).status, 403);
  const expired = new URL(link, 'https://site.example');
  expired.searchParams.set('exp', '1');
  assert.equal((await handleRequest(new Request(expired), secretEnv)).status, 403);
  const missing = new URL(link, 'https://site.example');
  missing.searchParams.delete('sig');
  assert.equal((await handleRequest(new Request(missing), secretEnv)).status, 403);
  const wrongRoute = link.replace('/api/proxy/stream', '/api/proxy/caption');
  assert.equal((await handleRequest(request(wrongRoute), secretEnv)).status, 403);
  assert.equal(calls, 1);
});

test('unsigned proxy remains available to legacy clients with an explicit allowlist', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('video', { headers: { 'content-type': 'video/mp4' } }));
  const response = await proxyRequest('/api/proxy/stream', 'https://cdn.example/video.mp4', allowedEnv);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'video');
});

test('stream proxy passes ranges and sends the body without buffering', async (t) => {
  let bodyController;
  const body = new ReadableStream({ start(controller) { bodyController = controller; controller.enqueue(new Uint8Array([1, 2])); } });
  let options;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    options = init;
    return new Response(body, { status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 5-8/100', 'accept-ranges': 'bytes' } });
  });
  // The upstream stream is not closed yet. A buffering proxy could not return here.
  const response = await proxyRequest('/api/proxy/stream', 'https://cdn.example/video.mp4', secretEnv, { headers: { Range: 'bytes=5-8' } });
  assert.equal(response.status, 206);
  assert.equal(options.headers.get('range'), 'bytes=5-8');
  assert.equal(options.redirect, 'manual');
  assert.equal(response.headers.get('content-range'), 'bytes 5-8/100');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy'), /sandbox/);
  bodyController.enqueue(new Uint8Array([3, 4]));
  bodyController.close();
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3, 4]);
});

test('validates every redirect and rejects redirects to a private or unapproved host', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/private' } });
  });
  let response = await proxyRequest('/api/proxy/stream', 'https://cdn.example/redirect', secretEnv);
  assert.equal(response.status, 400);
  assert.equal(calls, 1);

  globalThis.fetch.mock.mockImplementation(async () => {
    calls += 1;
    return new Response(null, { status: 302, headers: { location: 'https://evil.example/file' } });
  });
  response = await proxyRequest('/api/proxy/stream', 'https://cdn.example/redirect', allowedEnv);
  assert.equal(response.status, 403);
  assert.equal(calls, 2);
});

test('preserves 304 and 416 range responses without trying to create an invalid 304 body', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 304, headers: { etag: '"abc"' } }));
  let response = await proxyRequest('/api/proxy/stream', 'https://cdn.example/video.mp4');
  assert.equal(response.status, 304);
  assert.equal(response.headers.get('etag'), '"abc"');
  assert.equal(await response.text(), '');

  globalThis.fetch.mock.mockImplementation(async () => new Response(null, { status: 416, headers: { 'content-range': 'bytes */100' } }));
  response = await proxyRequest('/api/proxy/stream', 'https://cdn.example/video.mp4');
  assert.equal(response.status, 416);
  assert.equal(response.headers.get('content-range'), 'bytes */100');
});

test('subtitle proxy converts SRT to VTT and keeps existing VTT', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('\uFEFF1\r\n00:00:01,500 --> 00:00:02,000\r\nHello\r\n'));
  const response = await proxyRequest('/api/proxy/caption', 'https://cdn.example/sub.srt');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/vtt/);
  assert.equal(await response.text(), 'WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.000\nHello\n');
  assert.equal(toWebVtt('WEBVTT\n\nHello'), 'WEBVTT\n\nHello');
});

test('subtitle size limit applies even without Content-Length', async (t) => {
  let cancelled = false;
  let produced = 0;
  const chunks = new ReadableStream({
    pull(controller) {
      produced += 1;
      controller.enqueue(new Uint8Array(1024 * 1024));
      if (produced === 7) controller.close();
    },
    cancel() { cancelled = true; },
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(chunks));
  const response = await proxyRequest('/api/proxy/caption', 'https://cdn.example/large.srt');
  assert.equal(response.status, 413);
  assert.equal(cancelled, true);
  assert.match((await response.json()).error, /too large/);
});

test('HEAD forwards its method and media receives the original MP4 MIME fallback', async (t) => {
  let method;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    method = options.method;
    return new Response(null, { headers: { 'content-length': '123' } });
  });
  const response = await proxyRequest('/api/proxy/stream', 'https://cdn.example/video.mp4', secretEnv, { method: 'HEAD' });
  assert.equal(method, 'HEAD');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'video/mp4');
  assert.equal(response.headers.get('content-length'), '123');
  assert.equal(await response.text(), '');
});

test('signed stream URLs forward the correct playback referer and protect it from tampering', async (t) => {
  let forwarded;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls += 1;
    forwarded = options.headers;
    return new Response('video', { headers: { 'content-type': 'video/mp4' } });
  });
  const referer = 'https://movieboxonline.net/movies/avatar-abc?id=123';
  const origin = 'https://movieboxonline.net';
  const link = await buildProxyUrl(secretEnv, '/api/proxy/stream', 'https://cdn.example/video.mp4', { Referer: referer, Origin: origin });
  assert.equal((await handleRequest(request(link), secretEnv)).status, 200);
  assert.equal(forwarded.get('referer'), referer);
  assert.equal(forwarded.get('origin'), origin);
  assert.equal(calls, 1);

  const tampered = new URL(link, 'https://site.example');
  tampered.searchParams.set('ref', 'https://movieboxonline.net/movies/other');
  assert.equal((await handleRequest(new Request(tampered), secretEnv)).status, 403);
  const foreignOrigin = new URL(link, 'https://site.example');
  foreignOrigin.searchParams.set('origin', 'https://evil.example');
  assert.equal((await handleRequest(new Request(foreignOrigin), secretEnv)).status, 403);
  assert.equal(calls, 1);

  const unsigned = new URL('/api/proxy/stream?url=https%3A%2F%2Fcdn.example%2Fvideo.mp4', 'https://site.example');
  unsigned.searchParams.set('ref', referer);
  assert.equal((await handleRequest(new Request(unsigned), allowedEnv)).status, 403);
  const untrusted = await buildProxyUrl(secretEnv, '/api/proxy/stream', 'https://cdn.example/video.mp4', { Referer: 'https://evil.example/' });
  assert.equal(new URL(untrusted, 'https://site.example').searchParams.has('ref'), false);
});
