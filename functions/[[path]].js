/**
 * Cloudflare Pages adapter.
 *
 * Pages serves the files in the build output directory (demo-website) and
 * sends everything else to this catch-all function, which reuses the exact
 * same handler as the Workers deployment.
 *
 * Pages settings: build command = (empty), build output directory = demo-website
 */

import worker from '../src/index.js';

export const onRequest = (context) => worker.fetch(context.request, context.env, context);
