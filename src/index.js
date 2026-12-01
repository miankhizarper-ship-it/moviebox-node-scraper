/**
 * Cloudflare Workers entry point.
 *
 * Deploy with:  npx wrangler deploy
 * Local dev:    npx wrangler dev
 */

import { handleRequest } from './app.js';

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
