/**
 * Edge caching for the read-only JSON endpoints.
 *
 * Uses Cloudflare's Cache API (caches.default), which is shared by every
 * isolate in a data centre. That cuts upstream calls and makes repeat
 * requests fast. Outside Workers (Node, tests) the helper is a no-op.
 */

function defaultCache(env) {
  if (env && env.DISABLE_EDGE_CACHE) return null;
  try {
    if (typeof caches !== 'undefined' && caches && caches.default) return caches.default;
  } catch {
    // ignore
  }
  return null;
}

function withHeader(response, name, value) {
  const headers = new Headers(response.headers);
  headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Serve `producer()`'s response from the edge cache when possible, otherwise
 * run it and store the result for `ttlSeconds`.
 */
export async function edgeCached(request, env, ctx, ttlSeconds, producer) {
  const cache = defaultCache(env);
  if (!cache || request.method !== 'GET') {
    return producer();
  }

  const cacheKey = new Request(request.url, { method: 'GET' });

  try {
    const hit = await cache.match(cacheKey);
    if (hit) return withHeader(hit, 'X-Edge-Cache', 'HIT');
  } catch (error) {
    console.warn('[cache] match failed:', error?.message || error);
  }

  const fresh = await producer();
  if (fresh.status !== 200) return fresh;

  // These payloads are small JSON documents, so buffering once is fine and
  // lets us hand the same bytes to both the cache and the client.
  const body = await fresh.arrayBuffer();
  const headers = new Headers(fresh.headers);
  headers.set('Cache-Control', `public, max-age=${ttlSeconds}`);
  headers.delete('X-Edge-Cache');

  const stored = new Response(body, { status: 200, headers });
  const put = cache.put(cacheKey, stored).catch((error) => {
    console.warn('[cache] put failed:', error?.message || error);
  });

  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put);
  else await put;

  headers.set('X-Edge-Cache', 'MISS');
  return new Response(body, { status: 200, headers });
}
