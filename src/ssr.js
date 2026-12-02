/**
 * Last-resort search through the public site's server-rendered Nuxt data.
 * This is deliberately limited to the first page and to subjects that carry
 * a real ID, slug, title, and type. It is not a replacement for the BFF's
 * full search index or pagination.
 */

import { WEB_USER_AGENT } from './constants.js';
import { HttpError, fetchWithTimeout, parseUpstreamJson, readTextWithLimits } from './http.js';

export const SEARCH_PAGE_ORIGINS = [
  'https://netnaija.film',
  'https://movieboxonline.net',
  'https://movieboxhd.net',
];

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 5_000;

function normalize(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Extract subject records from Nuxt's flattened, index-referenced JSON. */
export function extractSearchSubjects(html, query) {
  const match = String(html).match(/<script\b(?=[^>]*\bid\s*=\s*["']__NUXT_DATA__["'])[^>]*>([\s\S]*?)<\/script\s*>/i);
  if (!match) return [];

  let entries;
  try {
    entries = parseUpstreamJson(match[1]);
  } catch {
    return [];
  }
  if (!Array.isArray(entries) || entries.length > 100_000) return [];

  // A property in Nuxt's table is an index, including when its resolved
  // value is itself a number. Do not follow arbitrary objects or cycles.
  const dereference = (index) => {
    let current = index;
    const visited = new Set();
    for (let depth = 0; depth < 8; depth += 1) {
      if (!Number.isSafeInteger(current) || current < 0 || current >= entries.length || visited.has(current)) return null;
      visited.add(current);
      const value = entries[current];
      if (Array.isArray(value) && ['Reactive', 'ShallowReactive', 'Ref', 'ShallowRef'].includes(value[0])) {
        current = value[1];
        continue;
      }
      return value;
    }
    return null;
  };

  const terms = normalize(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const seen = new Set();
  const subjects = [];

  for (const record of entries) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    if (!Object.hasOwn(record, 'subjectId') || !Object.hasOwn(record, 'detailPath') || !Object.hasOwn(record, 'title')) continue;
    const id = dereference(record.subjectId);
    const title = dereference(record.title);
    const detailPath = dereference(record.detailPath);
    const subjectType = dereference(record.subjectType);
    if ((typeof id !== 'string' && typeof id !== 'number') || typeof title !== 'string' || typeof detailPath !== 'string') continue;
    const subjectId = String(id);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(subjectId) || !title.trim() || detailPath.length > 200 || !detailPath || /[\u0000-\u001f\u007f\s]/.test(detailPath)) continue;
    if (subjectType !== 1 && subjectType !== 2 && subjectType !== '1' && subjectType !== '2') continue;
    // A rendered page can also contain unrelated recommendations. Retain only
    // recognizable matches rather than presenting those as search results.
    const normalizedTitle = normalize(title);
    if (!terms.every((term) => normalizedTitle.includes(term)) || seen.has(subjectId)) continue;
    seen.add(subjectId);

    const cover = dereference(record.cover);
    const coverUrl = cover && typeof cover === 'object' && !Array.isArray(cover) ? dereference(cover.url) : null;
    subjects.push({
      subjectId,
      title,
      subjectType,
      detailPath,
      releaseDate: dereference(record.releaseDate),
      imdbRatingValue: dereference(record.imdbRatingValue ?? record.imdbRate),
      genre: dereference(record.genre),
      language: dereference(record.language),
      cover: typeof coverUrl === 'string' ? { url: coverUrl } : null,
    });
  }
  return subjects;
}

/** Try site pages only after the native and H5 APIs have both failed. */
export async function searchWebPages(query, page, perPage) {
  // The SSR endpoints do not provide a verified page-number contract. Never
  // return page 1 again for later pages or misrepresent failures as no results.
  if (page !== 1) throw new HttpError(502, 'Website fallback only supports the first search page');
  const failures = [];
  for (const origin of SEARCH_PAGE_ORIGINS) {
    const url = new URL('/search-result', origin);
    url.searchParams.set('keyword', query);
    try {
      const response = await fetchWithTimeout(url.toString(), {
        method: 'GET',
        headers: { 'User-Agent': WEB_USER_AGENT, Accept: 'text/html', Referer: `${origin}/` },
        redirect: 'manual',
      }, TIMEOUT_MS);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        failures.push(`${url.hostname}: HTTP ${response.status}`);
        continue;
      }
      const html = await readTextWithLimits(response, { maxBytes: MAX_HTML_BYTES, timeoutMs: TIMEOUT_MS });
      const subjects = extractSearchSubjects(html, query);
      if (subjects.length) return subjects.slice(0, perPage);
      failures.push(`${url.hostname}: no usable search data`);
    } catch (error) {
      failures.push(`${url.hostname}: ${error.status === 504 ? 'timeout' : 'unavailable'}`);
    }
  }
  console.warn('[moviebox] website search fallback failed:', failures.join('; '));
  throw new HttpError(502, 'MovieBox website search is unavailable');
}
