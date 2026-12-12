import http from 'node:http';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRegisteredResultKind } from '../../project-overview/domain/registered-result.mjs';

const taskRoute = /^\/api\/tasks\?id=([a-z0-9][a-z0-9-]{1,79})$/;
const readRoute = /^(\/project\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]*)(\?[^\r\n]*)?$/;
const responseHeaders = ['content-type', 'content-security-policy', 'x-content-type-options', 'referrer-policy'];
const single = (req, name) => {
  const keys = req.rawHeaders.filter((key, index) => index % 2 === 0 && key.toLowerCase() === name);
  return keys.length === 1;
};
const exactKeys = (obj, keys) => obj !== null && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));
const text = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 2000;
const runStates = new Set(['ready', 'claimed', 'running', 'waiting', 'verification', 'failed', 'accepted', 'recovery']);
function projectedRun(run) {
  const hasResult = !!run && Object.hasOwn(run, 'registeredResult');
  const hasKind = !!run && Object.hasOwn(run, 'registeredResultKind');
  const fields = ['state', ...(hasResult ? ['registeredResult'] : []), ...(hasKind ? ['registeredResultKind'] : [])];
  if (!exactKeys(run, fields) || !runStates.has(run.state) ||
      (hasResult && !['success','failed'].includes(run.registeredResult)) ||
      (hasKind && (!hasResult || !isRegisteredResultKind(run.registeredResultKind,run.registeredResult)))) return undefined;
  return { state:run.state, ...(hasResult ? { registeredResult:run.registeredResult } : {}),
    ...(hasKind ? { registeredResultKind:run.registeredResultKind } : {}) };
}
function projectedFixedGitObservation(value) {
  if (!exactKeys(value, ['registeredMachine', 'serverObservedAtMs', 'status']) || !['fresh','stale'].includes(value.status) ||
      typeof value.registeredMachine !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.registeredMachine) ||
      !Number.isSafeInteger(value.serverObservedAtMs) || value.serverObservedAtMs < Date.UTC(2000, 0, 1) ||
      value.serverObservedAtMs > Date.now()) return undefined;
  return { registeredMachine:value.registeredMachine, serverObservedAtMs:value.serverObservedAtMs, status:value.status };
}
const port = n => Number.isInteger(n) && n >= 1 && n <= 65535;

// This listener is a backend for private Tailscale Serve, not a public service.
// Serve overwrites identity headers; this companion never forwards writes.
// Host-local processes can already read and operate the loopback Hub directly.
export function createTailnetTaskProxy({ publicOrigin, backendPort, ownerLogin } = {}) {
  const publicUrl = new URL(publicOrigin);
  if (publicUrl.origin !== publicOrigin || publicUrl.protocol !== 'https:' || publicUrl.username || publicUrl.password ||
      !/^[a-z0-9-]+\.tail[a-z0-9]+\.ts\.net$/.test(publicUrl.hostname) || !port(backendPort) ||
      typeof ownerLogin !== 'string' || !/^[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+$/.test(ownerLogin)) {
    throw new Error('Private Serve origin, loopback Hub port, and exact owner login are required');
  }
  const publicHost = publicUrl.host;
  const upstreamHost = '127.0.0.1:' + backendPort;

  const server = http.createServer(async (req, res) => {
    function refuse(status) {
      res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end();
    }
    const { method, url } = req;
    if (req.socket.localAddress !== '127.0.0.1' || req.socket.remoteAddress !== '127.0.0.1' ||
        !single(req, 'host') || req.headers.host !== publicHost) return refuse(403);
    const owner = single(req, 'tailscale-user-login') && req.headers['tailscale-user-login'] === ownerLogin;
    const origin = req.headers.origin;
    if (origin !== undefined && (!single(req, 'origin') || origin !== publicOrigin)) return refuse(403);
    const site = req.headers['sec-fetch-site'];
    if (site && (!single(req, 'sec-fetch-site') || !['same-origin', 'none'].includes(site)) &&
        !(method === 'GET' && url === '/project/' && req.headers['sec-fetch-mode'] === 'navigate' &&
          req.headers['sec-fetch-dest'] === 'document')) return refuse(403);

    const id = taskRoute.exec(url)?.[1];
    if (id) {
      if (!owner) return refuse(403);
      if (method !== 'GET') { res.setHeader('Allow', 'GET'); return refuse(405); }
    } else {
      if (!['GET', 'HEAD'].includes(method)) { res.setHeader('Allow', 'GET, HEAD'); return refuse(405); }
      if (url === '/') { res.writeHead(302, { Location:'/project/', 'Cache-Control':'no-store' }); return res.end(); }
      const route = readRoute.exec(url);
      if (!route || route[1].split('/').some(p => p === '.' || p === '..')) return refuse(404);
    }
    if (req.headers['transfer-encoding'] ||
        (req.headers['content-length'] && req.headers['content-length'] !== '0')) return refuse(400);

    const upstream = http.request({
      hostname:'127.0.0.1', port:backendPort, path:url, method, headers:{host:upstreamHost}, timeout:4000,
    }, source => {
      const headers = { 'cache-control':'no-store', 'x-content-type-options':'nosniff' };
      for (const name of responseHeaders) if (source.headers[name]) headers[name] = source.headers[name];
      source.on('error', () => { if (!res.headersSent) refuse(502); else res.destroy(); });
      if (!id) {
        if (owner && url === '/project/ui-source.json' && source.headers['x-hub-task-detail'] === 'available') {
          headers['x-hub-task-detail'] = 'available';
        }
        res.writeHead(source.statusCode, headers);
        source.pipe(res);
        return;
      }
      if (source.statusCode !== 200) { source.resume(); return refuse(source.statusCode >= 400 ? source.statusCode : 502); }
      const chunks = [];
      let size = 0;
      source.on('data', chunk => {
        size += chunk.length;
        if (size > 128_000) source.destroy(new Error('Unexpected upstream response size'));
        else chunks.push(chunk);
      });
      source.on('end', () => {
        if (res.writableEnded || res.destroyed) return;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!Number.isSafeInteger(body.revision) || body.revision < 1) return refuse(502);
          const task = body.task;
          if (source.headers['x-hub-local-management'] !== 'available' || task?.id !== id ||
              !text(task.status) || typeof task.owner !== 'string' ||
              typeof task.nextAction !== 'string') return refuse(502);
          const output = { revision:body.revision, task:{ id, status:task.status, owner:task.owner, nextAction:task.nextAction } };
          const latestRun = projectedRun(body.latestRun);
          if (latestRun) {
            output.latestRun = latestRun;
            const fixedGitObservation = projectedFixedGitObservation(body.fixedGitObservation);
            if (fixedGitObservation) output.fixedGitObservation = fixedGitObservation;
          }
          if (!Object.hasOwn(body, 'latestRun') && source.headers['x-hub-task-planning'] === 'planned') {
            headers['x-hub-task-planning'] = 'planned';
          }
          headers['x-hub-local-management'] = 'available';
          res.writeHead(200, { ...headers, 'content-type':'application/json; charset=utf-8' });
          res.end(JSON.stringify(output));
        } catch { if (!res.headersSent) refuse(502); else res.destroy(); }
      });
    });
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => { if (!res.headersSent) refuse(502); else res.destroy(); });
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    upstream.end();
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 8_000;
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (process.argv.length !== 3 || !file || !isAbsolute(file)) throw new Error('An absolute owner-controlled config file is required');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (!exactKeys(config, ['publicOrigin','listenPort','backendPort','ownerLogin']) ||
      !port(config.listenPort) || config.listenPort === config.backendPort) throw new Error('Invalid proxy configuration');
  createTailnetTaskProxy(config).listen(config.listenPort, '127.0.0.1');
}
