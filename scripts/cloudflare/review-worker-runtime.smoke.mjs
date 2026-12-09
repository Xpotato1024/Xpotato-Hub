import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const wranglerEntry = process.argv[2];
if (!wranglerEntry) {
  throw new Error('Pass the installed Wrangler bin/wrangler.js path');
}

const miniflareUrl = import.meta.resolve('miniflare', pathToFileURL(resolve(wranglerEntry)).href);
const { convertV4MiniflareOptions, Miniflare } = await import(miniflareUrl);
const script = await readFile(new URL('../../apps/review-worker/worker.mjs', import.meta.url), 'utf8');

const origin = 'https://review-worker.invalid';
let outboundRequests = 0;
const miniflare = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  port: 0,
  cf: false,
  modules: true,
  script,
  bindings: {
    REVIEW_ORIGIN: origin,
    ACCESS_ISSUER: 'https://access.invalid',
    ACCESS_AUDIENCE: 'local-smoke-audience',
    ACCESS_SUBJECT: 'local-smoke-subject',
  },
  outboundService() {
    outboundRequests += 1;
    throw new Error('Unexpected outbound request during the local smoke');
  },
}));

try {
  for (const route of ['/', '/api/reviews']) {
    for (const { method, headers } of [
      { method: 'GET' },
      { method: 'GET', headers: { 'cf-access-jwt-assertion': 'plain smoke text' } },
      { method: 'HEAD' },
    ]) {
      const label = `${method} ${route} (${headers ? 'plain header' : 'no assertion'})`;
      const response = await miniflare.dispatchFetch(`${origin}${route}`, {
        method, headers, redirect: 'manual',
      });
      assert.equal(response.status, 403, label);
      assert.equal(response.headers.get('Cache-Control'), 'no-store', label);
      assert.equal(await response.text(), method === 'HEAD' ? '' : 'Forbidden', label);
    }
  }

  const missing = await miniflare.dispatchFetch(`${origin}/missing`, { redirect: 'manual' });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('Cache-Control'), 'no-store');
  assert.equal(await missing.text(), 'Not found');

  const disallowed = await miniflare.dispatchFetch(`${origin}/api/reviews`, {
    method: 'POST', redirect: 'manual',
  });
  assert.equal(disallowed.status, 405);
  assert.equal(disallowed.headers.get('Allow'), 'GET, HEAD');
  assert.equal(disallowed.headers.get('Cache-Control'), 'no-store');
  assert.equal(await disallowed.text(), 'Method not allowed');
  assert.equal(outboundRequests, 0, 'Worker attempted an outbound request');
} finally {
  await miniflare.dispose();
}
console.log('Local Miniflare review Worker smoke passed');
