import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../demo-website/index.html', import.meta.url), 'utf8');
const script = await readFile(new URL('../demo-website/script.js', import.meta.url), 'utf8');
const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

function createPage(fetchImpl) {
  const dom = new JSDOM(html, { url: 'https://site.example/demo/', runScripts: 'outside-only' });
  dom.window.fetch = fetchImpl;
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  dom.window.HTMLMediaElement.prototype.play = () => Promise.resolve();
  dom.window.eval(script);
  return dom;
}

async function waitFor(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the UI');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('demo renders upstream text safely and uses API-issued proxy URLs', async () => {
  const calls = [];
  const title = '<img src=x onerror=alert(1)>';
  const dom = createPage(async (url) => {
    calls.push(url);
    if (url.startsWith('/search?')) return json({ results: [{ subject_id: '123', title, type: 'Movie', cover: 'https://cdn.example/poster.jpg' }] });
    if (url === '/detail/123') return json({ title: 'Chosen movie', type: 'Movie', release_date: '2024-01-01' });
    if (url === '/api/stream/123') return json({ streams: [{ url: 'https://cdn.example/movie.mp4', format: 'MP4', quality: 720, source: '<script>bad()</script>', proxy_url: '/api/proxy/stream?url=signed&exp=123&sig=abc' }] });
    if (url === '/api/stream/123/captions') return json({ captions: [{ url: 'https://cdn.example/en.srt', language: 'English', code: 'en', proxy_url: '/api/proxy/caption?url=signed&exp=123&sig=abc' }] });
    throw new Error(`Unexpected URL ${url}`);
  });
  try {
    const { document } = dom.window;
    await waitFor(() => document.querySelector('#subtitleSelect').options.length === 2);
    assert.equal(document.querySelector('h4').textContent, title);
    assert.equal(document.querySelector('h4 img'), null);
    assert.equal(document.querySelector('.stream-left small').textContent, '<script>bad()</script>');
    assert.equal(document.querySelector('.stream-left script'), null);
    assert.equal(document.querySelector('.result-card').tagName, 'BUTTON');
    assert.equal(document.querySelector('#movieTitle').textContent, 'Chosen movie');
    assert.equal(document.querySelector('#videoPlayer').getAttribute('src'), '/api/proxy/stream?url=signed&exp=123&sig=abc');
    assert.equal(document.querySelector('#subtitleSelect').options[1].value, '/api/proxy/caption?url=signed&exp=123&sig=abc');
    assert.equal(calls.filter((call) => call.startsWith('/detail/')).length, 1);
  } finally {
    dom.window.close();
  }
});

test('a late response for an older selection cannot overwrite the newer title', async () => {
  let releaseOldDetail;
  const oldDetail = new Promise((resolve) => { releaseOldDetail = resolve; });
  const dom = createPage(async (url) => {
    if (url.startsWith('/search?')) return json({ results: [{ subject_id: '1', title: 'First' }, { subject_id: '2', title: 'Second' }] });
    if (url === '/detail/1') return oldDetail;
    if (url === '/detail/2') return json({ title: 'Second chosen' });
    if (/^\/api\/stream\/[12]\/captions$/.test(url)) return json({ captions: [] });
    if (/^\/api\/stream\/[12]$/.test(url)) return json({ streams: [] });
    throw new Error(`Unexpected URL ${url}`);
  });
  try {
    const { document } = dom.window;
    await waitFor(() => document.querySelectorAll('.result-card').length === 2);
    document.querySelectorAll('.result-card')[1].click();
    await waitFor(() => document.querySelector('#movieTitle').textContent === 'Second chosen');
    releaseOldDetail(json({ title: 'First arrived late' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(document.querySelector('#movieTitle').textContent, 'Second chosen');
  } finally {
    dom.window.close();
  }
});

test('demo passes the search detail_path to detail and stream requests', async () => {
  const calls = [];
  const dom = createPage(async (url) => {
    calls.push(url);
    if (url.startsWith('/search?')) return json({ results: [{ subject_id: '123', title: 'Avatar', detail_path: 'avatar-abc' }] });
    if (url === '/detail/123?detail_path=avatar-abc') return json({ title: 'Avatar' });
    if (url === '/api/stream/123?detail_path=avatar-abc') return json({ streams: [] });
    if (url === '/api/stream/123/captions?detail_path=avatar-abc') return json({ captions: [] });
    throw new Error(`Unexpected URL ${url}`);
  });
  try {
    await waitFor(() => dom.window.document.querySelector('#movieTitle').textContent === 'Avatar');
    assert.ok(calls.includes('/detail/123?detail_path=avatar-abc'));
    assert.ok(calls.includes('/api/stream/123?detail_path=avatar-abc'));
  } finally {
    dom.window.close();
  }
});

test('demo distinguishes missing API routes from an unavailable upstream', async () => {
  for (const [status, expected] of [[404, /Search API not found/], [502, /MovieBox search is temporarily unavailable/]]) {
    const dom = createPage(async () => new Response('error', { status }));
    dom.window.console.error = () => {};
    try {
      await waitFor(() => expected.test(dom.window.document.querySelector('#resultsGrid').textContent));
      assert.match(dom.window.document.querySelector('#resultsGrid').textContent, expected);
    } finally {
      dom.window.close();
    }
  }
});

test('series controls load the selected season and pass its stream ID to captions', async () => {
  const calls = [];
  const slug = 'breaking-bad-abc';
  const dom = createPage(async (url) => {
    calls.push(url);
    if (url.startsWith('/search?')) return json({ results: [{ subject_id: '123', title: 'Breaking Bad', type: 'Series', subject_type: 2, detail_path: slug }] });
    if (url === `/detail/123?detail_path=${slug}`) return json({ title: 'Breaking Bad', type: 'Series' });
    if (url === `/episodes/123?detail_path=${slug}`) return json({ seasons: [{ season: 1, episode_count: 7 }, { season: 2, episode_count: 13 }] });
    if (url.startsWith(`/api/stream/123?detail_path=${slug}`)) {
      const params = new URL(url, 'https://site.example').searchParams;
      const id = `s${params.get('se')}e${params.get('ep')}`;
      return json({ streams: [{ id, url: `https://cdn.example/${id}.mp4`, format: 'MP4', proxy_url: `/api/proxy/stream?url=${id}` }] });
    }
    if (url.startsWith(`/api/stream/123/captions?detail_path=${slug}`)) return json({ captions: [] });
    throw new Error(`Unexpected URL ${url}`);
  });
  try {
    const { document, Event } = dom.window;
    await waitFor(() => calls.some((url) => url.includes('stream_id=s1e1')));
    assert.equal(document.querySelector('#episodeForm').hidden, false);
    assert.equal(document.querySelector('#episodeInput').max, '7');
    document.querySelector('#seasonInput').value = '2';
    document.querySelector('#seasonInput').dispatchEvent(new Event('change'));
    document.querySelector('#episodeInput').value = '3';
    document.querySelector('#episodeForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => calls.some((url) => url.includes('stream_id=s2e3')));
    assert.ok(calls.includes(`/api/stream/123?detail_path=${slug}&se=2&ep=3`));
    assert.ok(calls.includes(`/api/stream/123/captions?detail_path=${slug}&se=2&ep=3&stream_id=s2e3`));
    assert.equal(document.querySelector('#videoPlayer').getAttribute('src'), '/api/proxy/stream?url=s2e3');
    assert.equal(document.querySelector('#episodeInput').max, '13');
  } finally {
    dom.window.close();
  }
});

test('a detail failure does not hide a working stream, and manifests are not played as MP4', async () => {
  const dom = createPage(async (url) => {
    if (url.startsWith('/search?')) return json({ results: [{ subject_id: '123', title: 'Fallback title', type: 'Movie' }] });
    if (url === '/detail/123') return new Response('unavailable', { status: 502 });
    if (url === '/api/stream/123') return json({ streams: [
      { format: 'DASH', quality: 'Adaptive', url: 'https://cdn.example/video.mpd' },
      { format: 'MP4', quality: '720p', url: 'https://cdn.example/video.mp4', proxy_url: '/api/proxy/stream?url=mp4' },
    ] });
    if (url === '/api/stream/123/captions') return json({ captions: [] });
    throw new Error(`Unexpected URL ${url}`);
  });
  try {
    const { document } = dom.window;
    await waitFor(() => document.querySelectorAll('.stream-item').length === 2);
    assert.equal(document.querySelector('#movieTitle').textContent, 'Fallback title');
    assert.equal(document.querySelector('#videoPlayer').getAttribute('src'), '/api/proxy/stream?url=mp4');
    assert.equal(document.querySelector('.stream-item button').disabled, true);
    assert.equal(document.querySelector('.stream-item strong').textContent, 'Adaptive');
    document.querySelector('#videoPlayer').dispatchEvent(new dom.window.Event('error'));
    assert.match(document.querySelector('#metaSmall').textContent, /proxy configuration/);
  } finally {
    dom.window.close();
  }
});

test('sparse H5 episode availability is shown instead of implying every episode exists', async () => {
  const slug = 'breaking-bad-abc';
  const dom = createPage(async (url) => {
    if (url.startsWith('/search?')) return json({ results: [{ subject_id: '123', title: 'Breaking Bad', type: 'Series', subject_type: 2, detail_path: slug }] });
    if (url === `/detail/123?detail_path=${slug}`) return json({ title: 'Breaking Bad', type: 'Series' });
    if (url === `/episodes/123?detail_path=${slug}`) {
      return json({ seasons: [{ season: 1, episode_count: 7, available_episodes: [1, 2, 4, 5, 6, 7] }] });
    }
    if (url.startsWith(`/api/stream/123?detail_path=${slug}`)) {
      return json({ streams: [{ id: 's1e1', url: 'https://cdn.example/s1e1.mp4', format: 'MP4', proxy_url: '/api/proxy/stream?url=s1e1' }] });
    }
    if (url.startsWith(`/api/stream/123/captions?detail_path=${slug}`)) return json({ captions: [] });
    throw new Error(`Unexpected URL ${url}`);
  });
  try {
    const { document, Event } = dom.window;
    await waitFor(() => /Available episodes/.test(document.querySelector('#episodeStatus').textContent));
    assert.match(document.querySelector('#episodeStatus').textContent, /1, 2, 4, 5, 6, 7/);
    document.querySelector('#episodeInput').value = '3';
    document.querySelector('#episodeInput').dispatchEvent(new Event('input'));
    assert.match(document.querySelector('#episodeStatus').textContent, /Episode 3 is not listed/);
  } finally {
    dom.window.close();
  }
});
