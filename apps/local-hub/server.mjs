import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadData, mutate, execute } from './storage/store.mjs';

const repositoryRoot = new URL('../../', import.meta.url);
const publicPath = fileURLToPath(new URL('public/', repositoryRoot));
const defaultDataPath = fileURLToPath(new URL('runtime/data/tasks.json', repositoryRoot));

export function createServer(dataPath = defaultDataPath) {
  let writing = false;
  return http.createServer(async (req, res) => {
    const expected = new Set([`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`]);
    const host = req.headers.host || '';
    const remote = req.socket.remoteAddress;
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
    const reply = (code, content, type = 'application/json; charset=utf-8') => { res.writeHead(code, { ...headers, 'Content-Type': type }); res.end(content); };
    if (!expected.has(host) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return reply(403, '{"error":"localhostからアクセスしてください"}');
    try {
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname === '/api/tasks' && req.method === 'GET') return reply(200, JSON.stringify(await loadData(dataPath)));
      if (url.pathname === '/api/tasks' && req.method === 'PUT' || url.pathname === '/api/execution' && req.method === 'POST') {
        if (req.headers.origin !== `http://${host}` || !req.headers['content-type']?.startsWith('application/json')) return reply(403, '{"error":"同一originのJSON更新のみ許可"}');
        if (writing) return reply(409, '{"error":"更新中です。再読込して再試行してください"}');
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 100000) return reply(413, '{"error":"入力が大きすぎます"}'); chunks.push(chunk); }
        if (writing) return reply(409, '{"error":"更新中です。再読込して再試行してください"}');
        writing = true;
        try { return reply(200, JSON.stringify(await (url.pathname === '/api/execution' ? execute : mutate)(dataPath, JSON.parse(Buffer.concat(chunks).toString('utf8'))))); } finally { writing = false; }
      }
      if (!['GET', 'HEAD'].includes(req.method)) return reply(405, '{"error":"不正なmethod"}');
      const files = { '/': ['index.html', 'text/html'], '/app.mjs': ['app.mjs', 'text/javascript'], '/model.mjs': ['model.mjs', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
      const entry = files[url.pathname];
      if (!entry) return reply(404, '{"error":"見つかりません"}');
      reply(200, req.method === 'HEAD' ? '' : await readFile(resolve(publicPath, entry[0])), `${entry[1]}; charset=utf-8`);
    } catch (e) { reply(e.status || 400, JSON.stringify({ error: e.message })); }
  });
}

export async function startServer() {
  const port = Number(process.env.PORT || 4317);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORTは1024〜65535');
  await loadData(defaultDataPath);
  const server = createServer();
  server.listen(port, '127.0.0.1', () => console.log(`Task desk: http://localhost:${port} (loopback only)`));
  server.on('error', e => { console.error(e.message); process.exitCode = 1; });
}
