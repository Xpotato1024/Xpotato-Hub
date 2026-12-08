import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { projectAsset } from '../../project-overview/browser-assets.mjs';

const paths = new Set(['/', '/api/tasks', '/project/ui-source.json']);
const securityHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", 'X-Task-Desk-Access': 'read-only' };
export function tailnetIPv4(ip) {
  if (typeof ip !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  const octets = ip.split('.').map(Number);
  return octets.every(n => n >= 0 && n <= 255) && octets.join('.') === ip && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}
export function validateViewConfig(c) {
  if (!c || Object.keys(c).some(k => !['listenIP', 'listenPort', 'backendPort'].includes(k)) || !tailnetIPv4(c.listenIP)) throw new Error('既存Tailscale IPv4だけを指定してください');
  for (const key of ['listenPort', 'backendPort']) if (!Number.isInteger(c[key]) || c[key] < 1024 || c[key] > 65535) throw new Error('portは1024〜65535');
  if (c.listenPort === c.backendPort) throw new Error('元appとportを分離してください');
  return c;
}
function countHeader(req, name) {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === name) count++;
  return count;
}
export function viewRejection(req, c) {
  const host = `${c.listenIP}:${c.listenPort}`, origin = `http://${host}`;
  if (req.socket.localAddress !== c.listenIP || !tailnetIPv4(req.socket.remoteAddress)) return [403, 'Tailscale IPv4経路だけを受け付けます'];
  if (countHeader(req, 'host') !== 1 || req.headers.host !== host) return [403, '正確なTailscale IPとportで開いてください'];
  if (countHeader(req, 'origin') > 1 || (req.headers.origin !== undefined && req.headers.origin !== origin)) return [403, '別originからの読取は拒否します'];
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return [403, '別siteからの読取は拒否します'];
  return readOnlyViewRejection(req);
}
function readOnlyViewRejection(req) {
  if (!['GET', 'HEAD'].includes(req.method)) return [403, 'この入口は閲覧専用です。更新はlocalhostから行ってください'];
  if (!paths.has(req.url) && !projectAsset(req.url)) return [404, '見つかりません'];
  if (req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length'] !== '0')) return [400, '読取requestにbodyは不要です'];
  return null;
}
// Account authorization is intentionally delegated to the existing tailnet ACL.
// Identity/forwarding headers are ignored and never forwarded to the localhost app.
export function createReadOnlyViewHandler(backendPort, reject = readOnlyViewRejection) {
  return (req, res) => {
    const reply = (status, error) => { res.writeHead(status, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error })); };
    const rejection = reject(req); if (rejection) return reply(...rejection);
    if (req.url === '/') {
      res.writeHead(302, { ...securityHeaders, Location: '/project/' });
      return res.end();
    }
    const upstream = http.request({ hostname: '127.0.0.1', port: backendPort, path: req.url, method: req.url === '/api/tasks' ? 'GET' : req.method, headers: { Host: `127.0.0.1:${backendPort}` } }, result => {
      res.writeHead(result.statusCode, { ...securityHeaders, 'Content-Type': result.headers['content-type'] || 'application/octet-stream' });
      result.on('error', () => { if (!res.writableEnded) res.destroy(); });
      if (req.method === 'HEAD') { result.resume(); res.end(); } else result.pipe(res);
    });
    upstream.setTimeout(15000, () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => { if (!res.headersSent) reply(502, 'localhostの原本serverに接続できません'); else res.destroy(); });
    res.on('close', () => upstream.destroy()); upstream.end();
  };
}

export function createView(input) {
  const c = validateViewConfig(input);
  return http.createServer(createReadOnlyViewHandler(c.backendPort, req => viewRejection(req, c)));
}

export async function startView() {
  if (process.argv.length !== 4 || process.argv[3] !== '--approved-direct-readonly') throw new Error('承認後のみ: node tailnet-view.mjs runtime/config/tailnet-view.json --approved-direct-readonly');
  const c = validateViewConfig(JSON.parse(await readFile(process.argv[2], 'utf8')));
  const server = createView(c);
  server.listen(c.listenPort, c.listenIP, () => console.log(`Read-only view: http://${c.listenIP}:${c.listenPort}/project/ (existing ACL; no app account check)`));
  server.on('error', e => { console.error(e.message); process.exitCode = 1; });
}
