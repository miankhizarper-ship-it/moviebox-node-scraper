/**
 * Node.js entry point (local development and Vercel).
 *
 * The API itself lives in src/ and is written against Web-standard APIs, so
 * it runs unchanged on Cloudflare Workers. This file is only a thin bridge
 * that converts Express requests into Fetch API Requests and pipes the
 * Response back out, including streamed (video) bodies.
 *
 * For Cloudflare, deploy src/index.js with `npx wrangler deploy` instead.
 */

import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { handleRequest } from './src/app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ASSETS_ROOT = path.join(__dirname, 'demo-website');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
};

/** Minimal ASSETS binding so the same /demo/* routing works under Node. */
function createNodeAssets(rootDir) {
  return {
    async fetch(request) {
      let pathname;
      try {
        pathname = decodeURIComponent(new URL(request.url).pathname);
      } catch {
        return new Response('Bad request', { status: 400 });
      }

      if (pathname.endsWith('/')) pathname += 'index.html';
      const filePath = path.join(rootDir, path.normalize(pathname));
      if (!filePath.startsWith(rootDir + path.sep)) {
        return new Response('Not found', { status: 404 });
      }

      try {
        const data = await fs.readFile(filePath);
        return new Response(data, {
          status: 200,
          headers: {
            'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
            'Cache-Control': 'public, max-age=3600',
          },
        });
      } catch {
        return new Response('Not found', { status: 404 });
      }
    },
  };
}

function toWebRequest(req) {
  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) value.forEach((entry) => headers.append(key, entry));
    else headers.set(key, value);
  }
  // Every route is GET/HEAD, so the (unused) request body is not forwarded.
  return new Request(`${protocol}://${host}${req.originalUrl}`, { method: req.method, headers });
}

function sendWebResponse(res, response) {
  res.status(response.status);
  response.headers.forEach((value, key) => res.setHeader(key, value));

  if (!response.body) {
    res.end();
    return;
  }

  const stream = Readable.fromWeb(response.body);
  res.on('close', () => stream.destroy());
  stream.on('error', (error) => {
    console.error('Response stream failed:', error);
    res.destroy();
  });
  stream.pipe(res);
}

const app = express();
app.disable('x-powered-by');

const env = { ...process.env, ASSETS: createNodeAssets(ASSETS_ROOT) };
const ctx = {
  waitUntil: (promise) => {
    Promise.resolve(promise).catch(() => {});
  },
};

app.use(async (req, res) => {
  try {
    const response = await handleRequest(toWebRequest(req), env, ctx);
    sendWebResponse(res, response);
  } catch (error) {
    console.error('Request failed:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
    else res.end();
  }
});

// Vercel imports the Express app; only start a listener for `node server.js`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`MovieBox API running on http://localhost:${port}`);
  });
}

export default app;
