# MovieBox Scraper API

MovieBox scraper and demo website for **Cloudflare Workers**, Cloudflare Pages Functions, and Node.js/Vercel. The existing search, detail, episode, stream, caption and browse APIs are shared across all three runtimes.

> This project depends on third-party MovieBox endpoints. Availability, returned URLs, formats and authorization can change without notice. Only use or redistribute content you have the rights to access, and check your hosting provider's terms and usage limits.

## Requirements

- Node.js **22.12 or newer** and npm (required for the current Wrangler version).
- A Cloudflare account and a Workers subdomain or custom domain to deploy.

```bash
npm ci
npm test
```

## Deploy to Cloudflare Workers (recommended)

1. Optionally change `name` in `wrangler.toml` to a unique Worker name.
2. Authenticate with your Cloudflare account and deploy:

   ```bash
   npx wrangler login
   npm run cf:check       # bundle validation, no deployment
   npm run cf:deploy
   ```

3. **Enable playback securely.** Generate a unique random secret locally (for example, `openssl rand -hex 32`), then enter it privately when prompted:

   ```bash
   npx wrangler secret put PROXY_SECRET
   ```

   Do not put the secret in `wrangler.toml`, source control, or chat. Set the secret after the first deployment; Wrangler updates the Worker. Until `PROXY_SECRET` or `ALLOWED_PROXY_HOSTS` is configured, `/api/proxy/*` deliberately returns HTTP 503 rather than exposing an open proxy. Search and metadata routes do not require it.

4. Open the Worker URL printed by Wrangler. The demo is available at `/` and `/demo/`; `/health` checks that the Worker is running. The health check does **not** check MovieBox availability.

For an API consumed by a different website, set `CORS_ORIGIN` in `wrangler.toml` to the frontend's exact origin (for example `https://example.com`) and redeploy. The default `*` allows browser requests from any origin.

### Run the Worker locally

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars and replace its example with a unique random PROXY_SECRET.
npm run cf:dev
```

Open `http://localhost:8787`. `.dev.vars` and Wrangler state are ignored by Git. Local testing still needs access to the real upstream MovieBox services for search and playback.

## Cloudflare Pages alternative

1. Create a Pages project from the repository. Choose no framework, leave the build command empty, and set the build output directory to **`demo-website`**. Keep the project root at the repository root so Pages finds `functions/[[path]].js`.
2. In Pages project settings, add `PROXY_SECRET` as an encrypted environment variable for the environments you use (Production and/or Preview), then deploy/redeploy.
3. Pages serves the static site and the catch-all function serves the API and `/demo/`. The root `wrangler.toml` is the **Workers** configuration; configure Pages variables in the Pages dashboard.

For a local Pages smoke test, run `npm run pages:dev` (after creating `.dev.vars` as above). Open `http://localhost:8788` if you pass `-- --port 8788`; otherwise Wrangler prints the chosen port. Do not run both local Cloudflare servers against the same Wrangler state directory at once; pass `-- --persist-to .wrangler/pages-state` to isolate Pages state if needed.

## Run on Node / Vercel

```bash
# Use a unique secret, not the example below.
PROXY_SECRET="your-local-random-secret" npm run dev
```

Visit `http://localhost:3000`. For Vercel, import the repository and add `PROXY_SECRET` as an environment variable before deploying. `vercel.json` includes the demo files in the Node function. Vercel deployments and the real MovieBox upstream should be verified in your own account/network.

## API examples

```text
GET /health
GET /search?q=Avatar&page=1&per_page=20
GET /search/suggest?q=Avatar
GET /detail/8906247916759695608
GET /episodes/6207982430134357800
GET /api/stream/6207982430134357800?se=1&ep=1
GET /api/stream/6207982430134357800/captions?se=1&ep=1
GET /movies?page=1
GET /tv-series?page=1
GET /home
```

The original JSON fields and route shapes are retained. Each stream/caption also includes a relative `proxy_url`; use this value rather than constructing a proxy URL yourself. When `PROXY_SECRET` is set, that URL contains an HMAC signature and a six-hour expiry. Re-fetch the stream/caption endpoint after it expires. Upstream URLs may expire sooner. Browsers may require an additional DASH/HLS player for non-MP4 formats.

## Proxy and operational security

- `PROXY_SECRET` is recommended. It restricts proxy requests to URLs issued by this API; it is **not user authentication**. Anyone who can reach the API can request a signed URL. Add Cloudflare Access, WAF/rate limiting and usage monitoring if publishing publicly. CORS is not an authorization mechanism.
- `ALLOWED_PROXY_HOSTS` is an optional comma-separated list of trusted hostnames or suffixes, for example `cdn.example.com,media.example.net`. Subdomains are allowed. All redirect destinations must match too. Set it in Workers variables or Pages settings only if you know the actual upstream CDN and redirect hosts; otherwise valid streams may be rejected. Hostname checks alone cannot prevent DNS rebinding; use trusted providers and suitable network controls.
- For legacy clients that construct unsigned proxy URLs, an explicit `ALLOWED_PROXY_HOSTS` without `PROXY_SECRET` enables only those hosts. Setting both requires a valid signature **and** an allowed host. The proxy accepts HTTPS on the default port, not IP literals or local hostnames, and validates redirects.
- Video is streamed through rather than buffered; byte-range requests are forwarded. Captions are limited to 5 MB and converted from SRT to WebVTT. Media URLs are not edge-cached; successful metadata/search responses use short Cloudflare edge caches.
- Watch Cloudflare request, CPU, subrequest and bandwidth limits/costs. Playback still depends on the upstream, browser codec/format support, the user's region, and your Cloudflare plan and terms.

## Troubleshooting

- **503 on `/api/proxy/*`:** configure `PROXY_SECRET` or a trusted `ALLOWED_PROXY_HOSTS` and redeploy/restart.
- **403 on a proxy URL:** refresh `/api/stream/...` or `/captions` for a new signed URL; check the secret and any hostname allowlist, including redirect hosts.
- **502/504 on search or playback:** the upstream was unreachable, refused the request, or timed out. Check Workers logs and whether the MovieBox service is available from your Cloudflare region.
- **Video does not play:** check available formats and browser codec support; DASH/HLS may need a dedicated player. Upstream links and subtitle availability can change or expire.
