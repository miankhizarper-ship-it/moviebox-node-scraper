const searchInput = document.getElementById('searchInput');
const searchBtn = document.getElementById('searchBtn');
const resultsGrid = document.getElementById('resultsGrid');
const resultCount = document.getElementById('resultCount');
const movieTitle = document.getElementById('movieTitle');
const metaSmall = document.getElementById('metaSmall');
const subtitleSelect = document.getElementById('subtitleSelect');
const videoPlayer = document.getElementById('videoPlayer');
const episodeForm = document.getElementById('episodeForm');
const seasonInput = document.getElementById('seasonInput');
const episodeInput = document.getElementById('episodeInput');
const episodeStatus = document.getElementById('episodeStatus');

const placeholderPoster = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 750"%3E%3Crect width="500" height="750" fill="%23111827"/%3E%3Ctext x="250" y="380" text-anchor="middle" fill="%239ca3af" font-family="sans-serif" font-size="32"%3ENo poster%3C/text%3E%3C/svg%3E';
let searchSequence = 0;
let selectionSequence = 0;
let selectedItem = null;
let availableSeasons = [];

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
  return /^\d+$/.test(quality) ? `${quality}p` : quality;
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

function isPlayableStream(stream) {
  // Browsers generally cannot play DASH/HLS manifests in a plain <video> tag.
  return String(stream.format || '').toUpperCase() === 'MP4' || /\.mp4(?:[?#]|$)/i.test(stream.url || '');
}

function getPlayableStream(streams) {
  return streams.find(isPlayableStream) || null;
}

function isSeries(item) {
  return Number(item.subject_type) === 2 || String(item.type || '').toLowerCase() === 'series';
}

function updateEpisodeStatus() {
  const season = availableSeasons.find((item) => Number(item.season) === Number(seasonInput.value));
  if (!season || !(Number(season.episode_count) > 0)) {
    episodeInput.max = '9999';
    episodeStatus.textContent = availableSeasons.length ? 'Season not listed; you can still try it.' : '';
    return;
  }
  episodeInput.max = String(season.episode_count);
  const available = Array.isArray(season.available_episodes) ? season.available_episodes : [];
  if (available.length) {
    // H5 can report a full episode count while only some episodes exist.
    const list = available.length > 12 ? `${available.slice(0, 12).join(', ')}, …` : available.join(', ');
    const chosen = Number(episodeInput.value);
    const missing = chosen && !available.includes(chosen);
    episodeStatus.textContent = missing
      ? `Episode ${chosen} is not listed. Available: ${list}`
      : `Available episodes: ${list}`;
  } else {
    episodeStatus.textContent = `Up to ${season.episode_count} episodes in this season`;
  }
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

function renderStreams(streams, unavailable = false) {
  const streamList = document.createElement('div');
  streamList.className = 'stream-list';

  if (!streams.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = unavailable
      ? 'Streams are temporarily unavailable. Please try again.'
      : 'No streams available for this title or episode.';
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
    play.textContent = isPlayableStream(stream) ? 'Play' : 'Player required';
    play.disabled = !isPlayableStream(stream);
    if (play.disabled) play.title = 'DASH/HLS needs a compatible external player';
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

async function selectMovie(item, episodeSelection = null) {
  const sequence = ++selectionSequence;
  selectedItem = item;
  clearPlayer();
  movieTitle.textContent = 'Loading title…';
  metaSmall.textContent = 'Finding available streams';

  const series = isSeries(item);
  if (!episodeSelection) availableSeasons = [];
  const season = episodeSelection?.season ?? (series ? 1 : 0);
  const episode = episodeSelection?.episode ?? (series ? 1 : 0);
  seasonInput.value = String(season || 1);
  episodeInput.value = String(episode || 1);
  episodeForm.hidden = !series;
  updateEpisodeStatus();

  const id = encodeURIComponent(item.subject_id);
  const detailQuery = item.detail_path ? `?detail_path=${encodeURIComponent(item.detail_path)}` : '';
  const params = new URLSearchParams();
  if (item.detail_path) params.set('detail_path', item.detail_path);
  if (season) params.set('se', String(season));
  if (episode) params.set('ep', String(episode));
  const streamQuery = params.toString() ? `?${params}` : '';

  if (series && !availableSeasons.length) {
    fetchJson(`/episodes/${id}${detailQuery}`).then((data) => {
      if (sequence !== selectionSequence) return;
      availableSeasons = Array.isArray(data.seasons) ? data.seasons : [];
      updateEpisodeStatus();
    }).catch(() => {
      if (sequence === selectionSequence) episodeStatus.textContent = 'Season list unavailable; enter numbers manually.';
    });
  }

  const [detailResult, streamResult] = await Promise.allSettled([
    fetchJson(`/detail/${id}${detailQuery}`),
    fetchJson(`/api/stream/${id}${streamQuery}`),
  ]);
  if (sequence !== selectionSequence) return;

  const detail = detailResult.status === 'fulfilled' ? detailResult.value : item;
  // If search omitted the type, detail may still reveal a series.
  if (isSeries(detail) && !series) {
    selectedItem = { ...item, type: detail.type, subject_type: detail.subject_type };
    episodeForm.hidden = false;
    episodeStatus.textContent = 'Choose a season and episode to play.';
  }
  movieTitle.textContent = detail.title || item.title || 'Movie';
  metaSmall.textContent = `${detail.type || item.type || 'Movie'} • ${detail.release_date || item.release_date || 'N/A'} • IMDb ${detail.imdb_rating || item.imdb_rating || 'N/A'}`;
  if (detail.cover || item.cover) videoPlayer.poster = detail.cover || item.cover;

  if (streamResult.status === 'rejected') {
    renderStreams([], true);
    subtitleSelect.replaceChildren(new Option('Subtitles unavailable', ''));
    return;
  }
  const streams = Array.isArray(streamResult.value.streams) ? streamResult.value.streams : [];
  renderStreams(streams);
  const playable = getPlayableStream(streams);
  if (playable) {
    videoPlayer.src = proxyUrl('/api/proxy/stream', playable);
    videoPlayer.load();
  }

  // H5 captions need the video's ID and detail path. Passing the stream ID
  // avoids a second round of mirror probes when the native API is blocked.
  const captionStream = playable?.id ? playable : streams.find((stream) => stream.id);
  if (captionStream?.id && /^[A-Za-z0-9_-]{1,64}$/.test(String(captionStream.id))) {
    params.set('stream_id', String(captionStream.id));
    const format = String(captionStream.format || 'MP4').toUpperCase();
    if (['DASH', 'HLS'].includes(format)) params.set('format', format);
  }
  const captionQuery = params.toString() ? `?${params}` : '';
  try {
    const captionsData = await fetchJson(`/api/stream/${id}/captions${captionQuery}`);
    if (sequence !== selectionSequence) return;
    (captionsData.captions || []).forEach((sub) => {
      if (!sub.url) return;
      const option = new Option(`${sub.language} ${sub.code ? `(${sub.code})` : ''}`, proxyUrl('/api/proxy/caption', sub));
      option.dataset.lang = sub.code || 'en';
      subtitleSelect.add(option);
    });
  } catch {
    if (sequence === selectionSequence) subtitleSelect.replaceChildren(new Option('Subtitles unavailable', ''));
  }
}

videoPlayer.addEventListener('error', () => {
  if (videoPlayer.getAttribute('src')) {
    metaSmall.textContent = 'Playback failed. Check the proxy configuration, link expiry, and browser format support.';
  }
});

seasonInput.addEventListener('change', updateEpisodeStatus);
episodeInput.addEventListener('input', updateEpisodeStatus);
episodeForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!selectedItem || !episodeForm.reportValidity()) return;
  const season = Number(seasonInput.value);
  const episode = Number(episodeInput.value);
  if (!Number.isInteger(season) || !Number.isInteger(episode) || season < 1 || episode < 1) return;
  selectMovie(selectedItem, { season, episode });
});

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
