import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../apps/local-hub/server.mjs';
import { createView, tailnetIPv4, validateViewConfig, viewRejection } from '../apps/local-hub/tailnet-view.mjs';
import { writeData } from '../apps/local-hub/storage/store.mjs';
import { browserAssets } from '../project-overview/browser-assets.mjs';
import { seed } from './fixture.mjs';
const config = { listenIP: '100.64.0.1', listenPort: 4319, backendPort: 4317 };
function request(patch = {}) {
  const headers = { host: '100.64.0.1:4319', ...patch.headers };
  return { method: 'GET', url: '/api/tasks', socket: { localAddress: config.listenIP, remoteAddress: '100.100.10.5', ...patch.socket }, ...patch, headers, rawHeaders: patch.rawHeaders || Object.entries(headers).flat() };
}
test('direct view: Tailscale IPv4限定・wildcard/LAN/alias/設定拡張を拒否', () => {
  assert.ok(tailnetIPv4(config.listenIP)); assert.equal(validateViewConfig(config), config);
  for (const ip of ['0.0.0.0', '127.0.0.1', '192.168.3.12', '100.128.1.1', '100.063.1.1', '100.64.256.1', '::']) assert.throws(() => validateViewConfig({ ...config, listenIP: ip }));
  assert.throws(() => validateViewConfig({ ...config, allowWrites: true }));
});
test('direct view: DNS rebinding/別origin/別site/forwarded peer偽装を拒否', () => {
  assert.equal(viewRejection(request(), config), null);
  assert.equal(viewRejection(request({ method: 'HEAD', headers: { origin: 'http://100.64.0.1:4319', 'sec-fetch-site': 'same-origin' } }), config), null);
  for (const patch of [
    { headers: { host: 'evil.example:4319' } }, { headers: { host: 'hub.tail00000.ts.net:4319' } },
    { headers: { host: '100.64.0.1' } }, { headers: { origin: 'null' } }, { headers: { origin: 'http://100.64.0.1:8443' } },
    { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { 'sec-fetch-site': 'same-site' } },
    { socket: { localAddress: '0.0.0.0', remoteAddress: '100.100.10.5' } },
    { socket: { localAddress: config.listenIP, remoteAddress: '192.168.3.1' }, headers: { 'x-forwarded-for': '100.100.10.5' } },
    { rawHeaders: ['Host', '100.64.0.1:4319', 'Host', '100.64.0.1:4319'] }
  ]) assert.equal(viewRejection(request(patch), config)?.[0], 403);
});
test('direct view: 書込methodとfilesystemを拒否・本人identityは要求しない', () => {
  for (const method of ['PUT', 'POST', 'PATCH', 'DELETE', 'OPTIONS']) assert.equal(viewRejection(request({ method }), config)?.[0], 403);
  for (const url of ['/data/tasks.json', '/config/tailnet-view.json', '/api/tasks?file=private', 'http://evil.example/']) assert.equal(viewRejection(request({ url }), config)?.[0], 404);
  assert.equal(viewRejection(request({ headers: { 'content-length': '1' } }), config)?.[0], 400);
  assert.equal(viewRejection(request({ headers: { 'tailscale-user-login': 'other@example.invalid' } }), config), null);
});

test('HTTP: localhost と Tailnet 閲覧のルートを合成概要へ統一する', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-overview-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataPath = join(dir, 'tasks.json');
  await writeData(dataPath, seed);
  const server = createServer(dataPath);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const view = createView({ ...config, backendPort: server.address().port });
  // Exercise the real proxy on loopback with synthetic Tailnet socket addresses.
  view.prependListener('connection', socket => {
    Object.defineProperties(socket, {
      localAddress: { value: config.listenIP },
      remoteAddress: { value: '100.100.10.5' },
    });
  });
  view.listen(0, '127.0.0.1');
  try {
    await once(view, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const get = (path, options) => fetch(origin + path, options);
    const readOnly = (path, { method = 'GET' } = {}) => new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: view.address().port, path, method,
        headers: { Host: `${config.listenIP}:${config.listenPort}` },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), {
          status: res.statusCode, headers: res.headers,
        })));
      });
      req.on('error', reject);
      req.end();
    });
    for (const request of [get, readOnly]) {
      for (const method of ['GET', 'HEAD']) {
        const root = await request('/', { method, redirect: 'manual' });
        assert.equal(root.status, 302);
        assert.equal(root.headers.get('location'), '/project/');
        assert.equal(await root.text(), '');
      }
      const page = await request('/project/');
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /合成データのみ/);
      assert.doesNotMatch(html, /desk-link|タスクデスクへ/);
      for (const path of ['/index.html', '/app.mjs', '/model.mjs']) {
        assert.equal((await request(path)).status, 404, path);
      }
      const tasks = await request('/api/tasks');
      assert.equal(tasks.status, 200);
      assert.deepEqual(await tasks.json(), seed);
    }
    const management = await get('/management');
    assert.equal(management.status, 200);
    const managementHtml = await management.text();
    assert.match(managementHtml, /<title>端末・作業管理/);
    assert.doesNotMatch(managementHtml, /desk-link|タスクデスクへ/);
    assert.equal((await get('/style.css')).status, 200);
    for (const path of ['/management', '/style.css', '/local-review/review.html']) {
      assert.equal((await readOnly(path)).status, 404, path);
    }
    assert.equal((await readOnly('/', { method: 'POST' })).status, 403);

    const graphPath = '/project/?project=hub&view=overview&mode=branch&task=HUB-025';
    const graph = await get(graphPath);
    assert.equal(graph.status, 200);
    const html = await graph.text();
    assert.match(html, /合成データのみ/);
    assert.match(html, /id="branch-plot"/);
    const head = await get(graphPath, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal((await get(graphPath, { method: 'POST' })).status, 405);

    for (const [path, [, type]] of browserAssets) {
      const response = await get('/project' + path);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('content-type'), type, path);
      assert.ok((await response.text()).length > 0, path);
      assert.equal(viewRejection(request({ url: '/project' + path }), config), null, path);
    }
    assert.equal(viewRejection(request({ url: graphPath, method: 'HEAD' }), config), null);
    assert.equal(viewRejection(request({ url: graphPath, method: 'POST' }), config)?.[0], 403);
    for (const path of ['/project/api/tasks', '/project/api/github-review?pr=76',
      '/project/server.mjs', '/project/adapters/github-readonly.mjs', '/project/navigation-check.html']) {
      assert.equal((await get(path)).status, 404, path);
      assert.equal(viewRejection(request({ url: path }), config)?.[0], 404, path);
    }
    assert.equal(viewRejection(request({ url: '/management' }), config)?.[0], 404);
    assert.equal(viewRejection(request({ url: '/local-review/review.html' }), config)?.[0], 404);
  } finally {
    await Promise.all([server, view].map(listener =>
      new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))));
  }
});
