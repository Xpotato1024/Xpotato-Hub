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
const baselineResponse = await fetch(`http://127.0.0.1:${c.backendPort}/api/tasks`);
assert.equal(baselineResponse.status, 200); const baseline = await baselineResponse.json();
const report = { at: new Date().toISOString(), url: `${origin}/`, scope: 'actual direct-IP HTTP from LLM-01; other-device acceptance and ACL-wide scope not tested', checks: [] };
const cases = [
  ['API read without identity', {}, 200],
  ['HEAD API', { method: 'HEAD' }, 200],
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
  if (name === 'overview HTML') assert.match(r.body, /合成データのみ/);
  if (name === 'API read without identity') assert.deepEqual(JSON.parse(r.body), baseline);
  if (name === 'HEAD API') assert.equal(r.body, '');
  report.checks.push({ name, status: r.status, pass: true });
}
assert.equal(await tcpOpen('127.0.0.1', c.listenPort), false);
report.loopbackDirectPortClosed = true;
report.existingTCP = [];
for (const [address, port] of [['127.0.0.1', 8443], ['127.0.0.1', 21118], [c.listenIP, 21119]]) { const open = await tcpOpen(address, port); assert.equal(open, true); report.existingTCP.push({ address, port, open }); }
const after = await (await fetch(`http://127.0.0.1:${c.backendPort}/api/tasks`)).json(); assert.deepEqual(after, baseline);
report.localhostHealth = 200; report.dataUnchanged = true; report.revision = after.revision; report.tasks = after.tasks.length; report.pass = true;
await writeFile(new URL('../runtime/qa/direct-view-verification.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
