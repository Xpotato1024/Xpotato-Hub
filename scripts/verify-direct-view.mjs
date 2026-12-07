import http from 'node:http';
import net from 'node:net';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
const c = JSON.parse(await readFile(new URL('../runtime/config/tailnet-view.json', import.meta.url), 'utf8'));
const host = `${c.listenIP}:${c.listenPort}`, origin = `http://${host}`;
function probe({ path = '/api/tasks', method = 'GET', headers = {}, body = '', rawHeaders } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: c.listenIP, port: c.listenPort, path, method, timeout: 5000, headers: rawHeaders || { Host: host, ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }); req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout'))); req.end(body);
  });
}
function tcpOpen(address, port) {
  return new Promise(r => { const s = net.connect({ host: address, port }); s.setTimeout(1500); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); s.on('timeout', () => { s.destroy(); r(false); }); });
}
const sourcePath = '/project/ui-source.json';
const localhost = new URL('http://127.0.0.1:' + c.backendPort);
const ledgerResponse = await fetch(new URL('/api/tasks', localhost));
assert.equal(ledgerResponse.status, 200);
const ledger = await ledgerResponse.json();
const localSource = await fetch(new URL(sourcePath, localhost));
assert.equal(localSource.status, 200);
const source = await localSource.json();
assert.equal(source.version, 1);
assert.equal(source.source, 'local');
const report = { at: new Date().toISOString(), url: `${origin}/`, scope: 'actual direct-IP HTTP from LLM-01; other-device acceptance and ACL-wide scope not tested', checks: [] };
const cases = [
  ['API read without identity', {}, 200],
  ['HEAD API', { method: 'HEAD' }, 200],
  ['API path with query unavailable', { path: '/api/tasks?file=private' }, 404],
  ['project source without identity', { path: sourcePath }, 200],
  ['HEAD project source', { path: sourcePath, method: 'HEAD' }, 200],
  ['project source with same Origin', { path: sourcePath, headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } }, 200],
  ['project source with wrong Host', { path: sourcePath, headers: { Host: 'example.invalid' } }, 403],
  ['project source with wrong Origin', { path: sourcePath, headers: { Origin: 'http://example.invalid' } }, 403],
  ['project source with cross-site metadata', { path: sourcePath, headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403],
  ['project source with POST', { path: sourcePath, method: 'POST' }, 403],
  ['project source with query unavailable', { path: sourcePath + '?source=fixture' }, 404],
  ['project source with encoded path unavailable', { path: '/project/%75i-source.json' }, 404],
  ['fixture source module unavailable', { path: '/project/adapters/ui-fixture.mjs' }, 404],
  ['overview redirect', { path: '/' }, 302],
  ['overview redirect HEAD', { path: '/', method: 'HEAD' }, 302],
  ['overview HTML', { path: '/project/' }, 200],
  ['overview app', { path: '/project/app.mjs' }, 200],
  ['legacy HTML unavailable', { path: '/index.html' }, 404],
  ['legacy app unavailable', { path: '/app.mjs' }, 404],
  ['root model unavailable', { path: '/model.mjs' }, 404],
  ['management stylesheet unavailable', { path: '/style.css' }, 404],
  ['same-origin read', { headers: { Origin: origin } }, 200],
  ['identity header ignored; ACL is access boundary', { headers: { 'Tailscale-User-Login': 'other@example.invalid' } }, 200],
  ['wrong Host', { headers: { Host: 'evil.example.invalid:4319' } }, 403],
  ['MagicDNS alias Host not allowed', { headers: { Host: 'hub.tail00000.ts.net:4319' } }, 403],
  ['wrong Origin', { headers: { Origin: 'http://evil.example.invalid' } }, 403],
  ['null Origin', { headers: { Origin: 'null' } }, 403],
  ['cross-site rejected', { headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403],
  ['duplicate Host', { rawHeaders: ['Host', host, 'Host', host] }, 403],
  ['PUT forbidden', { method: 'PUT', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' }, 403],
  ['POST forbidden', { method: 'POST', body: '{}' }, 403],
  ['DELETE forbidden', { method: 'DELETE' }, 403],
  ['private file unavailable', { path: '/data/tasks.json' }, 404],
  ['not an open proxy', { path: 'http://evil.example.invalid/' }, 404]
];
for (const [name, options, expected] of cases) {
  const r = await probe(options); assert.equal(r.status, expected, name);
  if (r.status === 200 || r.status === 302) { assert.equal(r.headers['x-task-desk-access'], 'read-only'); assert.equal(r.headers['access-control-allow-origin'], undefined); }
  if (r.status === 302) assert.equal(r.headers.location, '/project/');
  if (name === 'overview HTML') {
    assert.match(r.body, /id="branch-plot"/);
    assert.doesNotMatch(r.body, /合成デモ|デモ時刻|clock-toggle/);
  }
  if (name === 'API read without identity') assert.deepEqual(JSON.parse(r.body), ledger);
  if (name === 'project source without identity' || name === 'project source with same Origin') {
    assert.deepEqual(JSON.parse(r.body), source);
  }
  if (options.method === 'HEAD') assert.equal(r.body, '');
  report.checks.push({ name, status: r.status, pass: true });
}
assert.equal(await tcpOpen('127.0.0.1', c.listenPort), false);
report.loopbackDirectPortClosed = true;
report.existingTCP = [];
for (const [address, port] of [['127.0.0.1', 8443], ['127.0.0.1', 21118], [c.listenIP, 21119]]) { const open = await tcpOpen(address, port); assert.equal(open, true); report.existingTCP.push({ address, port, open }); }
const after = await fetch(new URL('/api/tasks', localhost));
assert.equal(after.status, 200);
assert.deepEqual(await after.json(), ledger);
report.localhostHealth = after.status;
report.dataUnchanged = true;
report.revision = ledger.revision;
report.tasks = ledger.tasks.length;
report.pass = true;
await writeFile(new URL('../runtime/qa/direct-view-verification.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
