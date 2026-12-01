const searchInput = document.getElementById('searchInput');
const searchBtn = document.getElementById('searchBtn');
const resultsGrid = document.getElementById('resultsGrid');
const resultCount = document.getElementById('resultCount');
const movieTitle = document.getElementById('movieTitle');
const metaSmall = document.getElementById('metaSmall');
const subtitleSelect = document.getElementById('subtitleSelect');
const videoPlayer = document.getElementById('videoPlayer');

const placeholderPoster = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 750"%3E%3Crect width="500" height="750" fill="%23111827"/%3E%3Ctext x="250" y="380" text-anchor="middle" fill="%239ca3af" font-family="sans-serif" font-size="32"%3ENo poster%3C/text%3E%3C/svg%3E';
let searchSequence = 0;
let selectionSequence = 0;

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const error = new Error(body?.error || `Request failed: ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return res.json();
}

function formatQuality(value) {
  if (!value) return 'Unknown';
  const quality = String(value);
  return quality.toLowerCase().includes('p') ? quality : `${quality}p`;
}

// Prefer signed proxy URLs supplied by this API, but only if they point back
// to our own proxy endpoint. Older API responses can use the plain fallback.
function proxyUrl(endpoint, item) {
  if (item.proxy_url) {
    try {
      const parsed = new URL(item.proxy_url, window.location.origin);
      if (parsed.origin === window.location.origin && parsed.pathname === endpoint) {
        return `${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // Fall back to constructing the original, unsigned URL.
    }
  }
  return `${endpoint}?url=${encodeURIComponent(item.url || '')}`;
}

function getPlayableStream(streams) {
  // Browsers generally cannot play DASH/HLS manifests in a plain <video> tag.
  return streams.find((stream) =>
    String(stream.format || '').toUpperCase() === 'MP4' || /\.mp4(?:[?#]|$)/i.test(stream.url || ''),
  ) || null;
}

function showGridMessage(message) {
  const empty = document.createElement('div');
  empty.className = 'empty';
  empty.textContent = message;
  resultsGrid.replaceChildren(empty);
}

function renderResults(items) {
  resultsGrid.replaceChildren();
  resultCount.textContent = String(items.length);

  if (!items.length) {
    showGridMessage('No results found. Try a different title.');
    return;
  }

  items.forEach((item) => {
    const title = item.title || 'Untitled';
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'result-card';
    card.setAttribute('aria-label', `Select ${title}`);

    const image = document.createElement('img');
    image.alt = '';
    image.loading = 'lazy';
    image.src = item.cover || placeholderPoster;
    image.addEventListener('error', () => { image.src = placeholderPoster; }, { once: true });

    const body = document.createElement('div');
    body.className = 'card-body';
    const heading = document.createElement('h4');
    heading.textContent = title;
    const meta = document.createElement('div');
    meta.className = 'card-meta';
    const type = document.createElement('span');
    type.textContent = item.type || 'Movie';
    const year = document.createElement('span');
    year.textContent = item.release_date ? String(item.release_date).slice(0, 4) : 'N/A';
    meta.append(type, year);
    body.append(heading, meta);
    card.append(image, body);
    card.addEventListener('click', () => selectMovie(item));
    resultsGrid.appendChild(card);
  });
}

async function loadSearch(query) {
  const sequence = ++searchSequence;
  // An older title request must not overwrite a newer search.
  selectionSequence += 1;
  showGridMessage('Searching…');
  resultCount.textContent = '…';
  resultsGrid.setAttribute('aria-busy', 'true');

  try {
    const data = await fetchJson(`/search?q=${encodeURIComponent(query)}`);
    if (sequence !== searchSequence) return;
    renderResults(data.results || []);
    if (data.results?.length) await selectMovie(data.results[0]);
  } catch (error) {
    if (sequence !== searchSequence) return;
    console.error(error);
    resultCount.textContent = '0';
    if (error.status === 404) {
      showGridMessage('Search API not found. Check that the Worker and routes were deployed.');
    } else if (error.status === 502 || error.status === 504) {
      showGridMessage('MovieBox search is temporarily unavailable. Please try again later.');
    } else {
      showGridMessage('Unable to load results. Please try again.');
    }
  } finally {
    if (sequence === searchSequence) resultsGrid.removeAttribute('aria-busy');
  }
}

function clearPlayer() {
  videoPlayer.pause();
  videoPlayer.removeAttribute('src');
  videoPlayer.removeAttribute('poster');
  videoPlayer.querySelectorAll('track').forEach((track) => track.remove());
  videoPlayer.load();
  subtitleSelect.replaceChildren(new Option('Subtitles Off', ''));
  document.querySelector('.stream-list')?.remove();
}

function renderStreams(streams) {
  const streamList = document.createElement('div');
  streamList.className = 'stream-list';

  if (!streams.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'No streams available for this title.';
    streamList.appendChild(empty);
  }

  streams.forEach((stream) => {
    const item = document.createElement('div');
    item.className = 'stream-item';
    const left = document.createElement('div');
    left.className = 'stream-left';
    const format = document.createElement('span');
    format.className = 'stream-pill';
    format.textContent = stream.format || 'MP4';
    const quality = document.createElement('strong');
    quality.textContent = formatQuality(stream.quality);
    const source = document.createElement('small');
    source.textContent = stream.source || '';
    left.append(format, quality, source);

    const actions = document.createElement('div');
    actions.className = 'stream-btns';
    const url = proxyUrl('/api/proxy/stream', stream);
    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'stream-btn primary';
    play.textContent = 'Play';
    play.addEventListener('click', () => {
      videoPlayer.src = url;
      videoPlayer.load();
      videoPlayer.play().catch(() => {});
    });
    const open = document.createElement('a');
    open.className = 'stream-btn';
    open.href = url;
    open.target = '_blank';
    open.rel = 'noreferrer';
    open.textContent = 'Open';
    actions.append(play, open);
    item.append(left, actions);
    streamList.appendChild(item);
  });

  videoPlayer.insertAdjacentElement('afterend', streamList);
}

async function selectMovie(item) {
  const sequence = ++selectionSequence;
  clearPlayer();
  movieTitle.textContent = 'Loading title…';
  metaSmall.textContent = 'Finding available streams';

  const id = encodeURIComponent(item.subject_id);
  // H5 can resolve details/playback using the slug returned by search even
  // when the native MovieBox API is unavailable in the Worker's region.
  const detailQuery = item.detail_path ? `?detail_path=${encodeURIComponent(item.detail_path)}` : '';
  const captionsPromise = fetchJson(`/api/stream/${id}/captions`).catch(() => ({ captions: [] }));
  try {
    const [detail, streamRes] = await Promise.all([
      fetchJson(`/detail/${id}${detailQuery}`),
      fetchJson(`/api/stream/${id}${detailQuery}`),
    ]);
    if (sequence !== selectionSequence) return;

    movieTitle.textContent = detail.title || 'Movie';
    metaSmall.textContent = `${detail.type || 'Movie'} • ${detail.release_date || 'N/A'} • IMDb ${detail.imdb_rating || 'N/A'}`;
    if (detail.cover) videoPlayer.poster = detail.cover;

    const streams = (streamRes.streams || []).filter((stream) => !stream.url?.includes('.m3u8'));
    renderStreams(streams);
    const playable = getPlayableStream(streams);
    if (playable) {
      videoPlayer.src = proxyUrl('/api/proxy/stream', playable);
      videoPlayer.load();
    }

    const captionsData = await captionsPromise;
    if (sequence !== selectionSequence) return;
    (captionsData.captions || []).forEach((sub) => {
      if (!sub.url) return;
      const option = new Option(`${sub.language} ${sub.code ? `(${sub.code})` : ''}`, proxyUrl('/api/proxy/caption', sub));
      option.dataset.lang = sub.code || 'en';
      subtitleSelect.add(option);
    });
  } catch (error) {
    if (sequence !== selectionSequence) return;
    console.error(error);
    movieTitle.textContent = 'Stream unavailable';
    metaSmall.textContent = 'Unable to fetch details. Please try again.';
  }
}

subtitleSelect.addEventListener('change', () => {
  videoPlayer.querySelectorAll('track').forEach((track) => track.remove());
  if (!subtitleSelect.value) return;
  const track = document.createElement('track');
  track.kind = 'captions';
  track.label = 'Subtitle';
  track.srclang = subtitleSelect.selectedOptions[0]?.dataset.lang || 'en';
  track.default = true;
  track.src = subtitleSelect.value;
  videoPlayer.appendChild(track);
});

function searchFromInput() {
  const query = searchInput.value.trim();
  if (query) loadSearch(query);
}

searchBtn.addEventListener('click', searchFromInput);
searchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') searchFromInput();
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach((item) => item.classList.remove('active'));
    chip.classList.add('active');
    searchInput.value = chip.dataset.query;
    loadSearch(chip.dataset.query);
  });
});

videoPlayer.crossOrigin = 'anonymous';
loadSearch('Avatar');
