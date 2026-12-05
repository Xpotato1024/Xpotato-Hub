import test from 'node:test';
import assert from 'node:assert/strict';
import { tailnetIPv4, validateViewConfig, viewRejection } from '../apps/local-hub/tailnet-view.mjs';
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
