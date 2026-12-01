/**
 * Shared constants for the MovieBox scraper.
 *
 * Everything in src/ is written against Web-standard APIs only (fetch, Request,
 * Response, Headers, AbortController, TextEncoder, Web Crypto), so the exact
 * same code runs on Cloudflare Workers, Cloudflare Pages Functions and Node.js.
 */

// --- Upstream credentials / signing material ---------------------------------
export const SECRET_KEY_DEFAULT_B64 = 'NzZpUmwwN3MweFNOOWpxbUVXQXQ3OUVCSlp1bElRSXNWNjRGWnIyTw==';
export const SECRET_KEY_ALT_B64 = 'WHFuMm5uTzQxL0w5Mm8xaXVYaFNMSFRiWHZZNFo1Wlo2Mm04bVNMQQ==';

// --- User agents -------------------------------------------------------------
export const MODERN_USER_AGENT =
  'com.community.mbox.in/50020130 (Linux; U; Android 14; en_IN; Pixel 8; Build/UD1A.230803.041; Cronet/145.0.7582.0)';
export const WEB_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36';

// --- Upstream endpoints ------------------------------------------------------
export const API_BASE = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
export const NATIVE_API_BASE = 'https://api3.aoneroom.com';
// Mobile BFF hosts only. The H5/web API has a different path and lives in web.js.
export const NATIVE_API_BASES = [
  NATIVE_API_BASE,
  'https://api6.aoneroom.com',
  'https://api5.aoneroom.com',
  'https://api4.aoneroom.com',
  'https://api4sg.aoneroom.com',
  'https://api.inmoviebox.com',
];
export const BOOTSTRAP_URL =
  'https://apig.inmoviebox.com/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=4516404531735022304&page=1&perPage=1';
export const STREAM_REFERER = 'https://moviebox.ph/';
export const WEB_DOMAINS = [
  'https://123moviesfree.club',
  'https://movie-box.co',
  'https://movieboxonline.net',
  'https://sflix.film',
  'https://h5-api.aoneroom.com',
  'https://netnaija.film',
  'https://movieboxhd.net',
];

// --- Timeouts (apply to connection + response headers, never to a body that
//     is already streaming, so long video playback is not cut off) ------------
export const TIMEOUTS = {
  api: 10_000,
  streamProbe: 7_000,
  proxy: 15_000,
  caption: 10_000,
};

// --- Edge cache TTLs (seconds) ----------------------------------------------
export const CACHE_TTL = {
  search: 300,
  suggest: 300,
  detail: 3600,
  episodes: 3600,
  browse: 600,
  home: 600,
};
