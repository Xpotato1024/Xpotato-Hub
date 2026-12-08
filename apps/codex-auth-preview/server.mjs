import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexChild } from './app-server.mjs';
import { deviceLogin } from './login.mjs';
import { page, pagePolicy } from './page.mjs';
import { providerSetupRoutes } from './provider-setup.mjs';
import { createProviderCheck } from './providers.mjs';

const cookieName = '__Host-hub-codex-trial';
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const digest = value => createHash('sha256').update(value).digest();
const actions = new Set(['/api/check', '/api/start', '/api/reauth', '/api/cancel', '/api/status']);
const providerActions = new Map([
  ['/api/providers/claude', ['claude']],
  ['/api/providers/gemini', ['gemini']],
  ['/api/providers/claude/api', ['claude', 'api']],
  ['/api/providers/gemini/api', ['gemini', 'api']],
]);

function reply(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, max-age=0',
    'Content-Security-Policy': pagePolicy,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...headers,
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

async function readKey(req) {
  let text = '';
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256) throw new Error('Body too large');
    text += chunk.toString('utf8');
  }
  const { key } = JSON.parse(text);
  return typeof key === 'string' && keyPattern.test(key) ? key : '';
}

function hasHeader(req, name, expected) {
  const values = req.headersDistinct[name];
  return values?.length === 1 && values[0] === expected;
}

export function authPreview({
  origin, owner, target, key, spawnChild, challengeMs, rpcMs, providerEnv, providerFetch, diagnosticSink,
  antigravityCheck, providerSetup, setupReadOnly = false, issueSyntheticCodexLoginIntent,
  mode = 'keyed', bootstrapMs = 15 * 60_000, sessionMs = 30 * 60_000,
}) {
  const url = new URL(origin);
  const serveOnly = mode === 'serve-only';
  if (origin !== url.origin || url.protocol !== 'https:' || !url.hostname.endsWith('.ts.net') ||
      typeof owner !== 'string' || !owner || owner !== owner.trim() || /[,\r\n]/.test(owner) || !target ||
      !(serveOnly ? key === undefined : mode === 'keyed' && keyPattern.test(key ?? ''))) {
    throw new Error('Invalid preview configuration');
  }
  const login = deviceLogin(spawnChild, { challengeMs, rpcMs, diagnosticSink });
  const checkProvider = createProviderCheck({ env: providerEnv, fetchImpl: providerFetch, antigravityCheck });
  const setupRoutes = providerSetupRoutes(providerSetup);
  const pageOptions = { serveOnly, setupEnabled: setupRoutes.size > 0, setupReadOnly };
  const html = page(pageOptions);
  let bootstrap = serveOnly ? undefined : digest(key);
  const bootDeadline = Date.now() + bootstrapMs;
  const bootTimer = serveOnly ? undefined : setTimeout(() => { bootstrap = undefined; }, bootstrapMs);
  bootTimer?.unref();
  let failures = 0;
  let session;
  let sessionTimer;
  let closing;

  function openSession(hash) {
    session = { hash, deadline: Date.now() + sessionMs };
    sessionTimer = setTimeout(() => {
      session = undefined;
      void login.expireSession();
    }, sessionMs);
    sessionTimer.unref();
  }
  if (serveOnly) openSession();

  function activeSession(req) {
    if (!session || Date.now() >= session.deadline) return false;
    if (serveOnly) return true; // The caller already checked the Serve identity.
    const values = req.headers.cookie?.split(';').map(part => part.trim())
      .filter(part => part.startsWith(cookieName + '='));
    if (values?.length !== 1) return false;
    const value = values[0].slice(cookieName.length + 1);
    return keyPattern.test(value) && timingSafeEqual(digest(value), session.hash);
  }

  async function bootstrapOwner(req, res) {
    const inactive = () => reply(res, 429, { error: 'bootstrap-closed' });
    if (!bootstrap || Date.now() >= bootDeadline) return inactive();
    let candidate = '';
    try {
      candidate = await readKey(req);
    } catch {
      // Invalid payloads count toward the same launch-wide retry limit.
    }
    if (!bootstrap || closing || Date.now() >= bootDeadline) return inactive();
    if (!timingSafeEqual(digest(candidate), bootstrap)) {
      if (++failures >= 5) bootstrap = undefined;
      return reply(res, 401, { error: 'invalid-key' });
    }
    bootstrap = undefined;
    clearTimeout(bootTimer);
    const token = randomBytes(32).toString('base64url');
    openSession(digest(token));
    return reply(res, 200, { ok: true }, {
      'Set-Cookie': `${cookieName}=${token}; Path=/; Max-Age=${Math.ceil(sessionMs / 1000)}; Secure; HttpOnly; SameSite=Strict`,
    });
  }

  function sessionRequired(res) {
    return serveOnly ? reply(res, 410, { error: 'trial-expired' })
      : reply(res, 401, { error: 'owner-session-required' });
  }

  async function handle(req, res) {
    if (closing || req.socket.remoteAddress !== '127.0.0.1' ||
        !hasHeader(req, 'host', url.host) || !hasHeader(req, 'x-forwarded-proto', 'https') ||
        req.headersDistinct['tailscale-funnel-request'] !== undefined ||
        !hasHeader(req, 'tailscale-user-login', owner)) return reply(res, 403, { error: 'denied' });
    if (req.method === 'GET' && req.url === '/') {
      const content = setupReadOnly ? page({ ...pageOptions, sessionActive: activeSession(req) }) : html;
      return reply(res, 200, content, { 'Content-Type': 'text/html; charset=utf-8' });
    }
    const provider = providerActions.get(req.url);
    const setup = setupRoutes.get(req.url);
    const unlock = !serveOnly && req.url === '/api/session';
    const loginIntent = !serveOnly && req.url === '/api/codex-login-intent' &&
      typeof issueSyntheticCodexLoginIntent === 'function';
    if (req.method !== 'POST' || !(unlock || actions.has(req.url) || provider || setup || loginIntent)) {
      return reply(res, 404, { error: 'not-found' });
    }
    if (!hasHeader(req, 'origin', origin) || !hasHeader(req, 'content-type', 'application/json')) {
      return reply(res, 403, { error: 'denied' });
    }
    if (unlock) return bootstrapOwner(req, res);
    if (!activeSession(req)) return sessionRequired(res);
    const length = req.headers['content-length'];
    const acceptsConsent = setup && (req.url.endsWith('/confirm') || req.url.endsWith('/account'));
    if (!acceptsConsent && ((length !== undefined && length !== '0') || req.headers['transfer-encoding'] !== undefined)) {
      return reply(res, 400, { error: 'unexpected-body' });
    }
    if (loginIntent) {
      return issueSyntheticCodexLoginIntent(session.deadline) === true
        ? reply(res, 202, { accepted: true })
        : reply(res, 409, { error: 'intent-unavailable' });
    }
    if (setup) {
      const [status, body] = await setup(req, { isActive: () => activeSession(req), deadline: session.deadline });
      if (!activeSession(req)) return sessionRequired(res);
      return reply(res, status, body);
    }
    if (provider) {
      const result = await checkProvider(...provider);
      if (!activeSession(req)) return sessionRequired(res);
      return reply(res, 200, result);
    }
    const auth = req.url === '/api/status' ? login.snapshot()
      : req.url === '/api/cancel' ? await login.cancel()
        : await login.run(req.url.slice('/api/'.length), session.deadline);
    if (!activeSession(req)) return sessionRequired(res);
    return reply(res, 200, { ...auth, target });
  }

  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 500, { error: 'unavailable' });
      else res.destroy();
    });
  });
  server.maxConnections = 32;
  server.setTimeout(45_000, socket => socket.destroy());

  function stop() {
    if (!closing) {
      clearTimeout(bootTimer);
      clearTimeout(sessionTimer);
      bootstrap = undefined;
      session = undefined;
      const closed = new Promise(resolveClose => server.close(resolveClose));
      server.closeAllConnections();
      closing = Promise.all([closed, login.cancel()]);
    }
    return closing;
  }
  return { server, stop };
}

async function main() {
  const variables = process.env;
  const key = variables.HUB_CODEX_AUTH_KEY;
  delete variables.HUB_CODEX_AUTH_KEY;
  const exePath = variables.HUB_CODEX_AUTH_EXE;
  const profilePath = variables.HUB_CODEX_AUTH_HOME;
  const hash = variables.HUB_CODEX_AUTH_SHA256?.toLowerCase();
  const port = Number(variables.HUB_CODEX_AUTH_PORT ?? '4186');
  const target = variables.HUB_CODEX_AUTH_TARGET?.trim();
  const localPath = value => typeof value === 'string' && /^[A-Z]:[\\/]/i.test(value);
  if (process.platform !== 'win32' || !localPath(exePath) || !localPath(profilePath) ||
      !/^[a-f0-9]{64}$/.test(hash ?? '') || !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !target || target.length > 100) throw new Error('Invalid launch configuration');
  const [executable, profile] = await Promise.all([realpath(exePath), realpath(profilePath)]);
  const normalHome = await realpath(resolve(homedir(), '.codex')).catch(() => resolve(homedir(), '.codex'));
  if (!localPath(executable) || !localPath(profile) || !executable.toLowerCase().endsWith('\\codex.exe') ||
      profile.toLowerCase() === resolve(profile, '\\').toLowerCase() ||
      [homedir(), normalHome, variables.CODEX_HOME].some(path => path && resolve(path).toLowerCase() === profile.toLowerCase()) ||
      !(await stat(executable)).isFile() || !(await stat(profile)).isDirectory()) throw new Error('Invalid launch paths');
  const sha256 = createHash('sha256');
  for await (const chunk of createReadStream(executable)) sha256.update(chunk);
  if (sha256.digest('hex') !== hash) throw new Error('Codex binary mismatch');

  const preview = authPreview({
    origin: variables.HUB_CODEX_AUTH_ORIGIN,
    owner: variables.HUB_CODEX_AUTH_OWNER,
    target,
    key,
    mode: variables.HUB_CODEX_AUTH_MODE,
    spawnChild: () => codexChild(executable, profile),
    providerEnv: variables,
    diagnosticSink: variables.HUB_CODEX_AUTH_DIAGNOSTICS === '1'
      ? event => console.error(JSON.stringify(event)) : undefined,
  });
  preview.server.once('error', () => {
    process.exitCode = 1;
    console.error('Codex 認証プレビューを起動できません。ポートを確認してください。');
    void preview.stop();
  });
  preview.server.listen(port, '127.0.0.1', () => {
    console.log('Codex 認証プレビューのループバック待受を開始しました。');
  });
  process.once('SIGINT', () => { void preview.stop(); });
  process.once('SIGTERM', () => { void preview.stop(); });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error('Codex 認証プレビューの起動設定を確認してください。');
    process.exitCode = 1;
  });
}
