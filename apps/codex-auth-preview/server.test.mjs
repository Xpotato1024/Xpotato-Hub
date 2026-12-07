import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { Duplex } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { PROVIDER_RELEASE_CATALOG } from '../local-runner/provider-release-catalog.mjs';
import { createProviderSetupService } from '../local-runner/provider-setup-service.mjs';
import { createProviderSetupCoordinator } from './provider-setup-coordinator.mjs';
import { authPreview } from './server.mjs';

const origin = 'https://trial.example.ts.net:8443';
const owner = 'owner@example.invalid';
const key = 'A'.repeat(43);
const officialUrl = 'https://auth.openai.com/codex/device';
const id = 'c0deface-5432-1111-8888-0123456789ab';
const target = '試験端末 / 専用プロファイル';
const signedOut = { account: null, requiresOpenaiAuth: true };
const signedIn = {
  account: { type: 'chatgpt', email: 'fixture-email@example.invalid', accessToken: 'fixture-token' },
  requiresOpenaiAuth: true,
};
const code = 'TEST-0123';
const loginResponse = { type: 'chatgptDeviceCode', loginId: id, verificationUrl: officialUrl, userCode: code };

// Use Node's real HTTP parser over an in-memory socket pair in restricted environments.
function memoryConnection(server) {
  function endpoint() {
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        if (!this.peer.destroyed) this.peer.push(chunk);
        callback();
      },
      final(callback) {
        if (!this.peer.destroyed) this.peer.push(null);
        callback();
      },
      destroy(error, callback) {
        if (!this.peer.destroyed) this.peer.push(null);
        callback(error);
      },
    });
    socket.remoteAddress = '127.0.0.1';
    socket.setTimeout = () => socket;
    socket.setNoDelay = () => socket;
    socket.destroySoon = () => socket.end();
    return socket;
  }
  const client = endpoint();
  const host = endpoint();
  client.peer = host;
  host.peer = client;
  server.emit('connection', host);
  return client;
}

const fakeSource = `
  import { createInterface } from 'node:readline';
  const fixture = JSON.parse(process.argv[1]);
  let account = fixture.account;
  function send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
  function complete(params) { send({ method: 'account/login/completed', params }); }
  process.on('message', ({ account: current, notice, disconnect }) => {
    if (disconnect) process.exit(4);
    if (current) account = current;
    if (notice) complete(notice);
  });
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params, id } = JSON.parse(line);
    process.send({ method, params });
    const respond = result => send({ id, result });
    switch (method) {
      case 'initialize': respond({ userAgent: 'fixture' }); break;
      case 'initialized': break;
      case 'account/read': respond(account); break;
      case 'account/login/start':
        if (fixture.stall) break;
        if (fixture.startError) send({ id, error: { message: 'fixture-token' } });
        else {
          if (fixture.earlyCompletion) {
            account = fixture.earlyCompletion;
            complete({ loginId: fixture.login.loginId, success: true });
          }
          respond(fixture.login);
        }
        break;
      case 'account/login/cancel':
        complete({ loginId: params.loginId, success: true });
        respond({ status: 'canceled' });
        break;
      default: process.exit(5);
    }
  }
`;

async function fixture(t, overrides = {}) {
  const children = [];
  const messages = [];
  let account = overrides.account ?? signedOut;
  let cookie;
  const preview = authPreview({
    origin, owner, target, key, ...overrides,
    spawnChild() {
      if (overrides.spawnFailure) throw new Error('sensitive fixture');
      const child = spawn(process.execPath, ['--input-type=module', '-e', fakeSource, JSON.stringify({
        account, login: overrides.login ?? loginResponse, earlyCompletion: overrides.earlyCompletion,
        startError: overrides.startError, stall: overrides.stall,
      })], { stdio: ['pipe', 'pipe', 'ignore', 'ipc'], windowsHide: true });
      child.on('message', message => messages.push(message));
      children.push(child);
      return child;
    },
  });
  t.after(() => preview.stop());
  const tcp = process.env.HUB_CODEX_AUTH_TEST_TCP === '1';
  if (tcp) {
    preview.server.listen(0, '127.0.0.1');
    await once(preview.server, 'listening');
  }

  function call(path, { headers, method = 'POST', body, useCookie = true } = {}) {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const requestHeaders = {
      Host: new URL(origin).host, 'Content-Type': 'application/json',
      'X-Forwarded-Proto': 'https', 'Tailscale-User-Login': owner,
      ...(method === 'POST' ? { Origin: origin } : {}),
      ...(cookie && useCookie ? { Cookie: cookie } : {}),
      ...(encoded ? { 'Content-Length': Buffer.byteLength(encoded) } : {}),
      ...headers,
    };
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', path, method,
        ...(tcp ? { port: preview.server.address().port } : {
          createConnection: () => memoryConnection(preview.server),
        }),
        headers: Object.fromEntries(Object.entries(requestHeaders).filter(([, value]) => value !== undefined)),
      }, res => {
        res.setEncoding('utf8');
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          if (path === '/api/session' && res.statusCode === 200) cookie = res.headers['set-cookie'][0].split(';')[0];
          resolve({
            status: res.statusCode, headers: res.headers, text,
            data: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : undefined,
          });
        });
      });
      req.on('error', reject);
      req.end(encoded);
    });
  }
  async function unlock() {
    const response = await call('/api/session', { body: { key } });
    assert.equal(response.status, 200);
    return response;
  }
  async function state(expected) {
    const deadline = Date.now() + 3000;
    let response;
    do {
      response = await call('/api/status');
      if (response.data.state === expected && !response.data.busy) return response;
      await wait(15);
    } while (Date.now() < deadline);
    assert.fail(`Expected ${expected}, received ${response.data.state}`);
  }
  return {
    call, unlock, state, children, messages, preview,
    setAccount: next => { account = next; },
    notify: (notice, current) => children.at(-1).send({ notice, account: current }),
  };
}

function assertDiagnostics(events, expected) {
  let previous = 0;
  assert.deepEqual(events.map(({ atMs, ...event }) => {
    assert.ok(Number.isSafeInteger(atMs) && atMs >= previous && atMs <= Date.now());
    previous = atMs;
    return [event.phase, event.reason, Object.keys(event).sort()];
  }), expected.map(([phase, reason]) => [phase, reason, ['phase', 'reason']]));
}

test('preview requires owner and a one-use launch key for all API access', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/', { method: 'GET', headers: { 'Tailscale-User-Login': 'other' } })).status, 403);
  assert.equal((await f.call('/', { method: 'GET', headers: { 'Tailscale-Funnel-Request': '?1' } })).status, 403);
  assert.equal((await f.call('/', { method: 'GET', headers: { Host: '127.0.0.1' } })).status, 403);
  assert.equal((await f.call('/api/start')).status, 401);
  assert.equal((await f.call('/api/providers/gemini')).status, 401);
  assert.equal((await f.call('/api/providers/gemini/api')).status, 401);
  assert.equal((await f.call('/api/session', { body: { key }, headers: { Origin: 'https://other.ts.net' } })).status, 403);
  assert.equal((await f.call('/api/session?key=fixture', { body: { key } })).status, 404);
  const session = await f.unlock();
  assert.match(session.headers['set-cookie'][0], /^__Host-.*; Path=\/; Max-Age=1800; Secure; HttpOnly; SameSite=Strict$/);
  assert.doesNotMatch(session.text, /fixture|AAAA/);
  assert.equal((await f.call('/api/session', { body: { key } })).status, 429);
  assert.equal((await f.call('/api/start', { headers: { Origin: 'null' } })).status, 403);
  assert.equal((await f.call('/api/start', { headers: { 'Content-Type': 'text/plain' } })).status, 403);
  assert.equal((await f.call('/api/start', { body: { profile: 'different' } })).status, 400);
  assert.equal((await f.call('/api/start', { method: 'GET' })).status, 404);
  assert.equal((await f.call('/api/status', { headers: { 'Tailscale-User-Login': 'other' } })).status, 403);
  assert.equal((await f.state('unchecked')).headers['cache-control'], 'no-store, max-age=0');
  assert.equal(f.children.length, 0);
});

test('provider POST routes require explicit API selection and keep the Serve guards', async t => {
  const calls = [];
  const executablePath = 'C:\\fixture\\agy.exe';
  const expectedSha512 = 'a'.repeat(128);
  const reads = [];
  const antigravityCheck = t.mock.fn(async () => ({
    state: 'account-verified', stderr: 'fixture-private-output',
  }));
  const f = await fixture(t, {
    mode: 'serve-only',
    key: undefined,
    providerEnv: new Proxy({
      HUB_CODEX_AUTH_AGY_EXE: executablePath,
      HUB_CODEX_AUTH_AGY_SHA512: expectedSha512,
      HUB_CODEX_AUTH_CLAUDE_API_KEY: 'fixture-claude-key',
      HUB_CODEX_AUTH_GEMINI_API_KEY: 'fixture-gemini-key',
    }, { get: (env, field) => { reads.push(field); return env[field]; } }),
    antigravityCheck,
    providerFetch: async (url, options) => {
      calls.push({ url, options });
      return Response.json({ models: [{ name: 'models/fixture-secret' }] });
    },
  });

  const gemini = '/api/providers/gemini';
  assert.equal((await f.call(gemini, { method: 'GET' })).status, 404);
  assert.equal((await f.call(gemini, { headers: { Origin: 'https://other.ts.net' } })).status, 403);
  assert.equal((await f.call(gemini, { headers: { 'Tailscale-Funnel-Request': '?1' } })).status, 403);
  assert.equal((await f.call(gemini, { headers: { 'Tailscale-User-Login': 'other' } })).status, 403);
  assert.equal((await f.call(gemini, { body: { executablePath: 'fixture-user-path' } })).status, 400);
  assert.equal((await f.call(gemini + '?mode=api')).status, 404);
  assert.equal((await f.call('/api/providers/codex/api')).status, 404);
  assert.equal((await f.call('/api/providers/deepseek')).status, 404);
  assert.equal((await f.call('/api/providers/deepseek/api')).status, 404);
  assert.equal(antigravityCheck.mock.callCount(), 0);
  assert.deepEqual(reads, []);

  const account = await f.call(gemini);
  assert.equal(account.status, 200);
  assert.equal(account.headers['cache-control'], 'no-store, max-age=0');
  assert.deepEqual(account.data, {
    mode: 'account', method: 'google-antigravity', state: 'account-verified', checked: true,
  });
  assert.doesNotMatch(account.text, /fixture/);
  const claude = await f.call('/api/providers/claude');
  assert.equal(claude.status, 200);
  assert.deepEqual(claude.data, { mode: 'account', method: 'anthropic', state: 'unavailable', checked: false });
  assert.equal(antigravityCheck.mock.callCount(), 1);
  assert.deepEqual(antigravityCheck.mock.calls[0].arguments, [{ executablePath, expectedSha512 }]);
  assert.deepEqual(reads, ['HUB_CODEX_AUTH_AGY_EXE', 'HUB_CODEX_AUTH_AGY_SHA512']);

  const api = gemini + '/api';
  assert.equal((await f.call(api, { method: 'GET' })).status, 404);
  assert.equal((await f.call(api, { headers: { Origin: 'https://other.ts.net' } })).status, 403);
  assert.equal((await f.call(api, { headers: { 'Tailscale-Funnel-Request': '?1' } })).status, 403);
  assert.equal((await f.call(api, { headers: { 'Tailscale-User-Login': 'other' } })).status, 403);
  assert.equal((await f.call(api, { body: { key: 'fixture-user-key' } })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal(f.children.length, 0);

  const result = await f.call(api);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { mode: 'api', method: 'gemini-api', state: 'connected' });
  assert.equal(calls.length, 1);
  assert.equal(antigravityCheck.mock.callCount(), 1);
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1');
  assert.equal(calls[0].options.method, 'GET');
  assert.deepEqual(calls[0].options.headers, { 'x-goog-api-key': 'fixture-gemini-key' });
  assert.doesNotMatch(result.text, /fixture/);
  assert.equal(f.children.length, 0);
});

function syntheticRunner() {
  const identity = {
    runnerId: 'runner-fixture', endpointId: 'endpoint-fixture', profileId: 'profile-fixture',
    executionIdentity: 'private-fixture-user', certificateFingerprint: 'private-fixture-certificate',
    userDataDirectory: resolve('private-fixture-data'), installMode: 'user',
  };
  const executablePath = join(identity.userDataDirectory, 'fixture.exe');
  const runner = {
    identity, installed: new Set(['anthropic']), grants: [], calls: [],
    account: 'auth-required', installGate: Promise.resolve(),
  };
  runner.grant = (provider, operation = 'provider-setup') => {
    const { version, digest } = PROVIDER_RELEASE_CATALOG.find(release => release.provider === provider);
    runner.grants.push({ ...runner.identity, provider, operation, version, digest });
  };
  runner.coordinator = {
    runnerId: identity.runnerId,
    resolve(provider) {
      runner.calls.push(['inspect', provider]);
      const bound = { ...runner.identity };
      const service = createProviderSetupService({
        readRunnerIdentity: () => Object.keys(bound).every(field => runner.identity[field] === bound[field])
          ? runner.identity : null,
        evaluateGrant: scope => runner.grants.some(grant =>
          Object.entries(scope).every(([field, value]) => grant[field] === value)),
        async findExistingCli({ provider }) {
          runner.calls.push(['locate', provider]);
          return runner.installed.has(provider) ? executablePath : null;
        },
        async probeAccount({ provider }) {
          runner.calls.push(['probe', provider]);
          return runner.account;
        },
      }, () => ({
        plan: (provider, version) => ({ provider, version }),
        async install(plan) {
          runner.calls.push(['install', plan.provider, plan.version]);
          await runner.installGate;
          runner.installed.add(plan.provider);
          return { status: 'installed', executablePath };
        },
      }));
      return { identity: bound, service, cli: runner.installed.has(provider) ? 'installed' : 'missing' };
    },
  };
  return runner;
}

const setupRoute = (provider, action) => '/api/provider-setup/' + provider + '/' + action;

async function setupState(f, provider, expected) {
  for (let n = 0; n < 30; n++) {
    const response = await f.call(setupRoute(provider, 'status'));
    assert.equal(response.status, 200);
    if (response.data.state === expected) return response.data;
    await wait(10);
  }
  assert.fail('Provider setup did not reach ' + expected);
}

test('setup routes are absent by default and guard every configured action', async t => {
  const disabled = await fixture(t);
  await disabled.unlock();
  for (const action of ['plan', 'recheck']) {
    assert.equal((await disabled.call(setupRoute('codex', action))).status, 404);
  }
  assert.match((await disabled.call('/', { method: 'GET' })).text, /セットアップを利用できません/);

  const runner = syntheticRunner();
  const f = await fixture(t, { providerSetup: runner.coordinator });
  for (const action of ['plan', 'confirm', 'status', 'account', 'recheck']) {
    const path = setupRoute('codex', action);
    assert.equal((await f.call(path)).status, 401);
  }
  await f.unlock();
  for (const action of ['plan', 'confirm', 'status', 'account', 'recheck']) {
    const path = setupRoute('codex', action);
    for (const headers of [
      { Origin: 'https://other.ts.net' }, { Origin: undefined }, { Origin: [origin, origin] },
      { 'Tailscale-User-Login': 'other' }, { 'Tailscale-Funnel-Request': '?1' },
    ]) assert.equal((await f.call(path, { headers })).status, 403);
    assert.equal((await f.call(path, { method: 'GET' })).status, 404);
  }
  for (const provider of ['__proto__', 'other', 'gemini', 'codex%2f..']) {
    assert.equal((await f.call(setupRoute(provider, 'plan'))).status, 404);
  }
  assert.equal((await f.call(setupRoute('codex', 'plan') + '?runner=other')).status, 404);
  assert.equal((await f.call(setupRoute('codex', 'plan'), { body: { role: 'owner' } })).status, 400);
  assert.equal((await f.call(setupRoute('codex', 'recheck'), { body: { profileId: 'other' } })).status, 400);
  assert.equal((await f.call(setupRoute('codex', 'recheck') + '?runner=other')).status, 404);
  assert.equal((await f.call(setupRoute('gemini', 'recheck'))).status, 404);
  assert.deepEqual(runner.calls, []);
});

test('setup recheck through the real coordinator returns only a fresh state from the verified CLI', { timeout: 5000 }, async t => {
  const provider = 'codex';
  const route = action => setupRoute(provider, action);
  const identity = syntheticRunner().identity;
  const executablePath = resolve('fixture-approved', 'codex.exe');
  const { version, digest } = PROVIDER_RELEASE_CATALOG.find(release => release.provider === provider);
  let execution = identity;
  let setupGrant = true;
  let accountGrant = false;
  let verified = true;
  let approved = executablePath;
  let account = 'auth-required';
  let duringProbe;
  const probeAccount = t.mock.fn(async request => {
    assert.deepEqual(request.identity, identity);
    assert.equal(request.provider, provider);
    assert.equal(request.executablePath, executablePath);
    await duringProbe?.();
    return account;
  });
  const fetch = t.mock.fn(() => { throw new Error('Unexpected download'); });
  const publish = t.mock.fn(() => { throw new Error('Unexpected publish'); });
  const coordinator = createProviderSetupCoordinator({
    readRegisteredIdentity: () => identity,
    readExecutionContext: () => execution,
    evaluateGrant({ operation, ...scope }) {
      if (scope.provider !== provider) return false;
      assert.deepEqual(scope, { ...identity, provider, version, digest });
      return (operation === 'provider-setup' && setupGrant) ||
        (operation === 'provider-account-consent' && accountGrant);
    },
    readApprovedExecutable: () => approved,
    verifyExistingExecutable: () => verified,
    probeAccount,
  }, {
    platform: 'win32', arch: 'x64', fetch, publish,
    inspectPath(path, type, options) {
      if (options?.optional) return null;
      assert.equal(path, type === 'isDirectory' ? identity.userDataDirectory : executablePath);
      return { dev: 1n, ino: type === 'isDirectory' ? 1n : 2n, size: 101n, mtimeNs: 1n, ctimeNs: 1n };
    },
  });
  t.after(() => coordinator.close());
  const f = await fixture(t, { providerSetup: coordinator });
  await f.unlock();

  async function recheck(state) {
    const reply = await f.call(route('recheck'));
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.data, { state });
    assert.equal(reply.headers['cache-control'], 'no-store, max-age=0');
    assert.equal(reply.headers['set-cookie'], undefined);
  }

  await recheck('setup-denied');
  accountGrant = true;
  setupGrant = false;
  await recheck('setup-denied');
  setupGrant = true;
  execution = { ...identity, profileId: 'other-profile' };
  await recheck('setup-denied');
  execution = identity;
  verified = false;
  await recheck('setup-denied');
  verified = true;
  approved = null;
  await recheck('cli-required');
  approved = executablePath;
  assert.equal(probeAccount.mock.callCount(), 0);

  for (const [input, state] of [
    ['auth-required', 'auth-required'],
    ['account-verified', 'account-verified'],
    ['auth-rejected', 'account-denied'],
    [{ stdout: 'fixture-secret', url: officialUrl, session: key }, 'account-unknown'],
  ]) {
    account = input;
    await recheck(state);
    assert.deepEqual((await f.call(route('status'))).data, { state: 'idle' });
  }
  assert.equal(probeAccount.mock.callCount(), 4);
  account = 'account-verified';
  duringProbe = () => { accountGrant = false; };
  await recheck('setup-denied');
  assert.equal(probeAccount.mock.callCount(), 5);

  accountGrant = true;
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  t.after(() => finish.resolve());
  duringProbe = () => {
    started.resolve();
    return finish.promise;
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const pending = f.call(route('recheck'));
  await started.promise;
  const concurrent = await f.call(route('recheck'));
  assert.equal(concurrent.status, 409);
  assert.deepEqual(concurrent.data, { state: 'setup-busy' });
  t.mock.timers.tick(30 * 60_000);
  finish.resolve();
  const expired = await pending;
  assert.equal(expired.status, 401);
  assert.deepEqual(expired.data, { error: 'owner-session-required' });
  assert.equal(probeAccount.mock.callCount(), 6);
  assert.equal(fetch.mock.callCount() + publish.mock.callCount() + f.children.length, 0);
});

test('synthetic Runner setup over HTTP binds consent to one plan and keeps account consent separate', async t => {
  const runner = syntheticRunner();
  const install = Promise.withResolvers();
  runner.installGate = install.promise;
  t.after(() => install.resolve());
  const f = await fixture(t, { providerSetup: runner.coordinator, mode: 'serve-only', key: undefined });
  const provider = 'codex';
  const route = action => setupRoute(provider, action);
  const plan = await f.call(route('plan'));
  const release = PROVIDER_RELEASE_CATALOG.find(release => release.provider === provider);
  assert.deepEqual(plan.data.plan, {
    runnerId: 'runner-fixture', endpointId: 'endpoint-fixture', profileId: 'profile-fixture',
    provider, version: release.version, platform: release.platform, arch: release.arch, origin: release.origin,
    size: release.size, installMode: 'user', algorithm: release.algorithm, digest: release.digest, cli: 'missing',
  });
  assert.doesNotMatch(plan.text, /private-fixture|fixture.exe|official-account-flow/);
  assert.equal((await f.call(route('status'))).data.token, undefined);
  const answer = { token: plan.data.token, consent: true };
  assert.equal((await f.call(route('confirm'), { body: { ...answer, role: 'owner' } })).status, 400);
  assert.equal((await f.call(setupRoute('anthropic', 'confirm'), { body: answer })).status, 409);
  assert.equal((await f.call(route('account'), { body: answer })).status, 409);
  assert.equal((await f.call(route('confirm'), { body: { ...answer, consent: false } })).data.state, 'declined');
  assert.equal((await f.call(route('confirm'), { body: answer })).status, 409);
  assert.deepEqual(runner.calls, [['inspect', provider]]);

  async function confirm() {
    const { data } = await f.call(route('plan'));
    const body = { token: data.token, consent: true };
    assert.equal((await f.call(route('confirm'), { body })).status, 202);
    assert.equal((await f.call(route('confirm'), { body })).status, 409);
  }

  await confirm();
  await setupState(f, provider, 'setup-denied');
  assert.ok(runner.calls.every(([action]) => action === 'inspect'));
  runner.grant(provider);
  await confirm();
  await setupState(f, provider, 'running');
  assert.equal((await f.call(setupRoute('anthropic', 'plan'))).data.state, 'setup-busy');
  install.resolve();
  const ready = await setupState(f, provider, 'account-consent-required');
  assert.equal(ready.cli, 'installed');
  assert.equal(ready.flow, undefined);
  const accountAnswer = { token: ready.token, consent: true };
  assert.equal((await f.call(route('account'), { body: accountAnswer })).status, 202);
  await setupState(f, provider, 'setup-denied');

  runner.grant(provider, 'provider-account-consent');
  await confirm();
  const reused = await setupState(f, provider, 'account-consent-required');
  assert.equal(reused.cli, 'reused');
  assert.equal((await f.call(route('account'), { body: { token: reused.token, consent: true } })).status, 202);
  const official = await setupState(f, provider, 'official-account-flow');
  assert.equal(official.flow, 'codex-chatgpt-device-code');
  assert.equal(official.token, undefined);
  assert.deepEqual(runner.calls.filter(([action]) => action === 'install'), [['install', provider, release.version]]);
  assert.equal(f.children.length, 0);
});

test('consent for an old Runner is denied even when its replacement has a grant', async t => {
  const runner = syntheticRunner();
  const f = await fixture(t, { providerSetup: runner.coordinator });
  await f.unlock();
  const provider = 'anthropic';
  const { data } = await f.call(setupRoute(provider, 'plan'));
  assert.equal(data.plan.cli, 'installed');
  runner.identity = { ...runner.identity, certificateFingerprint: 'replacement-certificate' };
  runner.grant(provider);
  assert.equal((await f.call(setupRoute(provider, 'confirm'), { body: { token: data.token, consent: true } })).status, 202);
  await setupState(f, provider, 'setup-denied');
  assert.deepEqual(runner.calls, [['inspect', provider]]);
});

test('bootstrap locks after five failures and expires without spawning a child', async t => {
  const f = await fixture(t);
  for (let n = 0; n < 5; n++) {
    assert.equal((await f.call('/api/session', { body: { key: 'bad' } })).status, 401);
  }
  assert.equal((await f.call('/api/session', { body: { key } })).status, 429);
  const expired = await fixture(t, { bootstrapMs: 1 });
  await wait(15);
  assert.equal((await expired.call('/api/session', { body: { key } })).status, 429);
  assert.equal(f.children.length + expired.children.length, 0);
});

test('Serve-only is explicit and cannot be combined with a key', () => {
  for (const options of [{}, { mode: 'serve-only', key }, { mode: 'invalid', key }]) {
    assert.throws(() => authPreview({ origin, owner, target, ...options }), /Invalid preview configuration/);
  }
});

test('Serve-only denies untrusted requests before accessing status or starting a child', async t => {
  const f = await fixture(t, { mode: 'serve-only', key: undefined });
  for (const login of [undefined, 'other', owner.toUpperCase(), [owner, owner], [owner, 'other'], owner + ', other']) {
    const headers = { 'Tailscale-User-Login': login };
    assert.equal((await f.call('/', { method: 'GET', headers })).status, 403);
    for (const path of ['/api/status', '/api/start', '/api/providers/claude']) {
      assert.equal((await f.call(path, { headers })).status, 403);
    }
  }
  for (const headers of [
    { Origin: undefined }, { Origin: 'null' }, { Origin: 'https://other.ts.net' }, { Origin: [origin, origin] },
    { Host: '127.0.0.1' }, { 'X-Forwarded-Proto': 'http' }, { 'Tailscale-Funnel-Request': '?1' },
  ]) {
    assert.equal((await f.call('/api/start', { headers })).status, 403);
  }
  assert.equal((await f.call('/api/session', { body: { key } })).status, 404);
  assert.equal((await f.call('/api/start', { body: { key } })).status, 400);
  assert.equal((await f.call('/?key=' + key, { method: 'GET' })).status, 404);
  assert.equal((await f.call('/api/status?code=' + code)).status, 404);
  assert.equal(f.children.length, 0);
});

test('matching completion triggers a fresh ChatGPT account read and does not expose account data', async t => {
  const events = [];
  const f = await fixture(t, { diagnosticSink: event => events.push(event) });
  await f.unlock();
  assert.equal((await f.call('/api/check')).data.state, 'auth-required');
  const start = await f.call('/api/start');
  assert.equal(start.data.state, 'waiting');
  assert.equal(start.data.code, code);
  assert.ok(start.data.expiresAt > Date.now());
  assert.equal(start.headers['cache-control'], 'no-store, max-age=0');
  assert.doesNotMatch(start.text, new RegExp(id));
  assert.equal((await f.call('/api/status', { useCookie: false })).status, 401);
  assert.equal((await f.call('/api/start')).data.state, 'waiting');
  assert.equal(f.children.length, 2);
  f.notify({ loginId: 'other-attempt', success: true });
  assert.equal((await f.state('waiting')).data.code, code);
  f.notify({ loginId: id, success: true }, signedIn);
  const result = await f.state('auth-recognized');
  assert.doesNotMatch(result.text, /example\.invalid|fixture-token|TEST-0123/);
  assertDiagnostics(events, [
    ['checking-account', 'check-finished'],
    ['waiting', 'challenge-ready'],
    ['confirming', 'provider-reported-success'],
    ['confirming', 'auth-recognized'],
  ]);
  assert.deepEqual(f.messages.map(message => message.method), [
    'initialize', 'initialized', 'account/read',
    'initialize', 'initialized', 'account/read', 'account/login/start', 'account/read',
  ]);
  assert.deepEqual(f.messages.filter(x => x.method === 'account/read').map(x => x.params),
    Array(3).fill({ refreshToken: false }));
  assert.deepEqual(f.messages.find(x => x.method === 'account/login/start').params, { type: 'chatgptDeviceCode' });
  f.setAccount(signedIn);
  assert.equal((await f.call('/api/start')).data.state, 'auth-recognized');
  assert.equal((await f.call('/api/reauth')).data.state, 'waiting');
});

test('a matching provider success can leave local auth required', async t => {
  const events = [];
  const f = await fixture(t, { diagnosticSink: event => events.push(event) });
  await f.unlock();
  const { elements, handlers, timers, until } = await mobilePage(f);
  await until(() => !elements.get('panel').hidden);
  handlers.get('check:click')();
  await until(() => !elements.get('start').hidden);
  handlers.get('start:click')();
  await until(() => elements.get('code').textContent === code);
  f.notify({ loginId: id, success: true }, signedOut);
  const result = await f.state('auth-required');
  assert.deepEqual(result.data, { state: 'auth-required', busy: false, target });
  await timers[0]();
  assert.match(elements.get('status').textContent, /ログインが必要/);
  assert.equal(elements.get('code').textContent, '');
  assertDiagnostics(events, [
    ['checking-account', 'check-finished'],
    ['waiting', 'challenge-ready'],
    ['confirming', 'provider-reported-success'],
    ['confirming', 'local-auth-not-visible'],
  ]);
});

test('early matching completion still requires a fresh account and an API key cannot confirm it', async t => {
  const events = [];
  const f = await fixture(t, {
    earlyCompletion: { account: { type: 'apiKey', accessToken: 'fixture-token' }, requiresOpenaiAuth: true },
    diagnosticSink: event => events.push(event),
  });
  await f.unlock();
  const result = await f.call('/api/start');
  assert.equal(result.data.state, 'unavailable');
  assert.doesNotMatch(result.text, /fixture-token|TEST-0123/);
  assert.equal(f.messages.filter(x => x.method === 'account/read').length, 2);
  assertDiagnostics(events, [
    ['waiting', 'challenge-ready'],
    ['confirming', 'provider-reported-success'],
    ['confirming', 'local-auth-not-visible'],
  ]);
});

test('cancel, expiry and shutdown clear the challenge and send its exact login ID', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  for (const mode of ['cancelled', 'expired', 'shutdown']) {
    const events = [];
    const f = await fixture(t, {
      challengeMs: mode === 'expired' ? 250 : 10_000,
      diagnosticSink: event => events.push(event),
    });
    await f.unlock();
    assert.equal((await f.call('/api/start')).data.state, 'waiting');
    if (mode === 'expired') {
      const closed = once(f.children[0], 'close');
      t.mock.timers.tick(250);
      await closed;
    }
    if (mode === 'cancelled') await f.call('/api/cancel');
    if (mode === 'shutdown') await f.preview.stop();
    else assert.deepEqual((await f.call('/api/status')).data, { state: mode, busy: false, target });
    assert.deepEqual(f.messages.filter(x => x.method === 'account/login/cancel'),
      [{ method: 'account/login/cancel', params: { loginId: id } }]);
    assert.notEqual(f.children[0].signalCode ?? f.children[0].exitCode, null);
    assertDiagnostics(events, [
      ['waiting', 'challenge-ready'],
      ['waiting', mode === 'expired' ? 'challenge-expired' : 'cancelled'],
    ]);
  }
});

test('rejects a different verification URL, sanitizes errors and recovers after disconnect', async t => {
  const invalid = await fixture(t, { login: { ...loginResponse, verificationUrl: officialUrl + '?x=1' } });
  await invalid.unlock();
  const bad = await invalid.call('/api/start');
  assert.equal(bad.data.state, 'unavailable');
  assert.doesNotMatch(bad.text, /TEST-0123|https:/);
  assert.equal(invalid.messages.at(-1).method, 'account/login/cancel');

  const rpcEvents = [];
  const error = await fixture(t, { startError: true, diagnosticSink: event => rpcEvents.push(event) });
  await error.unlock();
  assert.doesNotMatch((await error.call('/api/start')).text, /fixture-token/);
  assertDiagnostics(rpcEvents, [['starting', 'rpc-failed']]);

  const events = [];
  const f = await fixture(t, { diagnosticSink: event => events.push(event) });
  await f.unlock();
  await f.call('/api/start');
  f.children[0].send({ disconnect: true });
  assert.equal((await f.state('unavailable')).data.code, undefined);
  assert.equal((await f.call('/api/start')).data.state, 'waiting');
  f.notify({ loginId: 'other-attempt', success: true, error: 'sensitive fixture' });
  f.notify({ loginId: id, success: false, error: 'sensitive fixture' });
  assert.doesNotMatch((await f.state('failed')).text, /sensitive fixture|TEST-0123/);
  assertDiagnostics(events, [
    ['waiting', 'challenge-ready'],
    ['waiting', 'transport-failed'],
    ['waiting', 'challenge-ready'],
    ['waiting', 'provider-negative-completion'],
  ]);
});

test('a stalled login-start clears its state after timeout', async t => {
  const events = [];
  const f = await fixture(t, { stall: true, rpcMs: 500, diagnosticSink: event => events.push(event) });
  await f.unlock();
  assert.equal((await f.call('/api/start')).data.state, 'unavailable');
  assert.equal((await f.state('unavailable')).data.code, undefined);
  assert.notEqual(f.children[0].signalCode ?? f.children[0].exitCode, null);
  assertDiagnostics(events, [['starting', 'transport-failed']]);
});

test('the owner session deadline cancels an active challenge and prevents further access', { timeout: 5000 }, async t => {
  for (const mode of ['keyed', 'serve-only']) {
    await t.test(mode, t => expiresOwnerSession(t, mode));
  }
});

async function expiresOwnerSession(t, mode) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const events = [];
  const keyed = mode === 'keyed';
  const f = await fixture(t, { mode, key: keyed ? key : undefined, sessionMs: 1200, diagnosticSink: event => events.push(event) });
  if (keyed) await f.unlock();
  const waiting = await f.call('/api/start');
  assert.equal(waiting.data.state, 'waiting');
  assert.equal(waiting.data.expiresAt, Date.now() + 1200);
  const ui = await mobilePage(f);
  await ui.until(() => ui.elements.get('code').textContent === code);
  const closed = once(f.children[0], 'close');
  t.mock.timers.tick(1200);
  await closed;
  await ui.timers[0]();
  const denied = keyed ? 401 : 410;
  assert.equal((await f.call('/api/status')).status, denied);
  assert.equal((await f.call('/api/start')).status, denied);
  assert.equal(ui.elements.get('code').textContent, '');
  assert.equal(ui.elements.get('challenge').hidden, true);
  assert.equal(ui.elements.get('panel').hidden, true);
  assert.deepEqual(f.messages.at(-1), { method: 'account/login/cancel', params: { loginId: id } });
  assertDiagnostics(events, [
    ['waiting', 'challenge-ready'],
    ['waiting', 'owner-session-expired'],
  ]);
}

test('the diagnostic sink is bounded and failures do not affect HTTP responses', async t => {
  const events = [];
  const f = await fixture(t, {
    spawnFailure: true,
    diagnosticSink(event) {
      events.push(event);
      throw new Error('sensitive sink error');
    },
  });
  assert.equal((await f.call('/api/start')).status, 401);
  assert.deepEqual(events, []);
  await f.unlock();
  for (let i = 0; i < 257; i++) {
    const response = await f.call('/api/start');
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { state: 'unavailable', busy: false, target });
  }
  assertDiagnostics(events, Array.from({ length: 256 }, () => ['launching', 'transport-failed']));
});

async function mobilePage(f) {
  const html = await f.call('/', { method: 'GET' });
  assert.equal(html.status, 200);
  assert.match(html.text, /<meta name="viewport"/);
  assert.match(html.headers['content-security-policy'], /frame-ancestors 'none'/);
  const elements = new Map();
  const handlers = new Map();
  const timers = [];
  const requests = [];
  const selection = {
    range: null,
    removeAllRanges() { this.range = null; },
    addRange(range) { this.range = range; },
  };
  const document = {
    activeElement: null,
    createRange: () => ({
      selectNodeContents(node) { this.textNode = node.firstChild; },
    }),
    getElementById(name) {
      if (elements.has(name)) return elements.get(name);
      const tag = html.text.match(new RegExp('<[^<>]+ id="' + name + '"[^<>]*>'))?.[0];
      if (!tag) return null;
      let hidden = /\bhidden\b/.test(tag);
      const initialText = html.text.slice(html.text.indexOf(tag) + tag.length).match(/^[^<]+/)?.[0];
      const node = {
        firstChild: initialText ? { text: initialText } : null, value: '', visibilityWrites: 0,
        removeAttribute(name) { if (name === 'datetime') delete this.dateTime; },
        get hidden() { return hidden; },
        set hidden(value) {
          this.visibilityWrites++;
          hidden = value;
        },
        get textContent() { return this.firstChild?.text ?? ''; },
        set textContent(text) {
          // Reassigning textContent replaces the selected text node, even for equal text.
          if (this.firstChild && selection.range?.textNode === this.firstChild) selection.removeAllRanges();
          this.firstChild = text ? { text } : null;
        },
        addEventListener: (event, fn) => handlers.set(name + ':' + event, fn),
      };
      elements.set(name, node);
      return node;
    },
  };
  const window = {
    location: { origin },
    addEventListener: (event, fn) => handlers.set(event, fn),
    setInterval: fn => { timers.push(fn); },
    navigator: {},
    getSelection: () => selection,
    async fetch(url, options) {
      requests.push(url);
      const response = await f.call(url, { body: options.body ? JSON.parse(options.body) : undefined });
      return { status: response.status, json: async () => response.data };
    },
  };
  runInNewContext(html.text.match(/<script>([\s\S]*?)<\/script>/)[1], { window, document });
  handlers.get('pageshow')();
  async function until(condition) {
    const deadline = Date.now() + 3000;
    while (!condition() && Date.now() < deadline) await wait(15);
    assert.ok(condition());
  }
  return { html, elements, handlers, timers, document, window, selection, until, requests };
}

test('registered setup screen uses the existing owner session and shows only plan and account checks', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const runner = syntheticRunner();
  const provider = 'anthropic';
  runner.grant(provider);
  runner.grant(provider, 'provider-account-consent');
  const f = await fixture(t, { providerSetup: runner.coordinator, setupReadOnly: true, sessionMs: 2000 });
  const ui = await mobilePage(f);
  const { elements, handlers, requests, until } = ui;
  assert.equal(elements.get('panel').hidden, true);
  assert.equal(elements.get('unlock').hidden, false);
  assert.match(elements.get('status').textContent, /所有者の接続キーを入力/);
  assert.deepEqual(requests, []);
  assert.match(ui.html.text, /CLI の導入とログインの開始に対応していません/);
  assert.doesNotMatch(ui.html.text, /<a\s|id="(?:setup-confirm|setup-account|start|claude-api-check|gemini-api-check)"/);

  elements.get('key').value = key;
  await handlers.get('unlock:submit')({ preventDefault() {} });
  assert.equal(elements.get('panel').hidden, false);
  assert.equal(elements.get('unlock').hidden, true);
  assert.match(elements.get('status').textContent, /接続済み/);
  assert.deepEqual(requests, ['/api/session']);
  assert.deepEqual(runner.calls, []);

  const reloaded = await mobilePage(f);
  assert.equal(reloaded.elements.get('panel').hidden, false);
  assert.equal(reloaded.elements.get('unlock').hidden, true);
  assert.deepEqual(reloaded.requests, []);

  elements.get('setup-provider').value = provider;
  handlers.get('setup-plan:click')();
  await until(() => /計画の確認ではアカウントは未確認/.test(elements.get('setup-status').textContent));
  assert.match(elements.get('setup-details').textContent, /利用可能な既存版あり/);
  assert.deepEqual(runner.calls, [['inspect', provider]]);

  const cases = [
    ['unknown', /CLI は確認できました。アカウントは未確認/],
    ['account-verified', /既存のログインを利用できます。ログイン操作は不要/],
    ['auth-required', /ログインが必要.*公式ログインを開き、本人が操作/],
    ['auth-rejected', /対象外の認証方式.*使用中の認証方式を確認/],
  ];
  for (const [state, message] of cases) {
    runner.account = state;
    handlers.get('setup-recheck:click')();
    await until(() => message.test(elements.get('setup-recheck-result').textContent));
  }

  runner.installed.delete(provider);
  handlers.get('setup-plan:click')();
  await until(() => /CLI の導入はこのプレビューでは未対応/.test(elements.get('setup-status').textContent));
  assert.match(elements.get('setup-details').textContent, /利用可能な既存版なし/);
  handlers.get('setup-recheck:click')();
  await until(() => /確認に使える CLI がありません。アカウントは未確認/.test(elements.get('setup-recheck-result').textContent));
  assert.deepEqual(requests, ['/api/session', setupRoute(provider, 'plan'),
    ...cases.map(() => setupRoute(provider, 'recheck')), setupRoute(provider, 'plan'), setupRoute(provider, 'recheck')]);
  assert.equal(f.children.length, 0);

  t.mock.timers.tick(2001);
  handlers.get('setup-recheck:click')();
  await until(() => elements.get('panel').hidden);
  assert.equal(elements.get('setup-recheck-result').textContent, '');
  assert.equal(elements.get('unlock').hidden, false);
});

test('setup screen waits for a plan, then for separate setup and login guidance clicks', async t => {
  const runner = syntheticRunner();
  const provider = 'anthropic';
  runner.grant(provider);
  runner.grant(provider, 'provider-account-consent');
  const f = await fixture(t, { providerSetup: runner.coordinator, mode: 'serve-only', key: undefined });
  const { elements, handlers, timers, until, requests } = await mobilePage(f);
  await until(() => !elements.get('panel').hidden);
  assert.deepEqual(runner.calls, []);
  elements.get('setup-provider').value = provider;
  handlers.get('setup-provider:change')();
  assert.equal(elements.get('setup-confirm').hidden, true);
  handlers.get('setup-plan:click')();
  await until(() => !elements.get('setup-confirm').hidden);
  assert.match(elements.get('setup-details').textContent, /runner-fixture.*endpoint-fixture.*profile-fixture/);
  assert.match(elements.get('setup-details').textContent, /利用可能な既存版あり/);
  assert.match(elements.get('setup-status').textContent, /アカウントは未確認.*アカウント認証を確認/);
  assert.equal(elements.get('setup-account').hidden, true);

  handlers.get('setup-decline:click')();
  await until(() => elements.get('setup-status').textContent.includes('見送りました'));
  assert.deepEqual(runner.calls, [['inspect', provider]]);
  handlers.get('setup-plan:click')();
  await until(() => !elements.get('setup-confirm').hidden);
  handlers.get('setup-confirm:click')();
  await until(() => elements.get('setup-status').textContent.includes('処理中'));
  await timers[1]();
  assert.equal(elements.get('setup-account').hidden, false);
  assert.match(elements.get('setup-status').textContent, /既存の CLI を再利用.*ログインの必要.*案内を確認/);
  assert.ok(!requests.includes(setupRoute(provider, 'account')));

  handlers.get('setup-account:click')();
  await until(() => elements.get('setup-status').textContent.includes('処理中'));
  await timers[1]();
  assert.match(elements.get('setup-status').textContent, /公式 Claude Code.*本人が Claude の公式画面で認証.*再確認/);
  assert.equal(elements.get('setup-account').hidden, true);
  assert.ok(!requests.includes(setupRoute(provider, 'recheck')));

  handlers.get('setup-recheck:click')();
  await until(() => elements.get('setup-recheck-result').textContent.includes('ログインが必要'));
  runner.account = 'account-verified';
  handlers.get('setup-recheck:click')();
  await until(() => elements.get('setup-recheck-result').textContent.includes('今回の照会でアカウント認証を確認'));
  assert.equal(requests.filter(path => path === setupRoute(provider, 'recheck')).length, 2);
  assert.match(elements.get('setup-recheck-result').textContent, /ログイン操作は不要/);
  assert.equal(elements.get('setup-status').textContent, '');
  handlers.get('setup-provider:change')();
  assert.equal(elements.get('setup-recheck-result').textContent, '');
  assert.equal(f.children.length, 0);
});

test('provider controls show account setup first and opt in to API checks by click', async t => {
  let probeState;
  const antigravityCheck = t.mock.fn(async () => ({ state: probeState }));
  const providerFetch = t.mock.fn();
  const f = await fixture(t, {
    mode: 'serve-only',
    key: undefined,
    providerEnv: {
      HUB_CODEX_AUTH_AGY_EXE: 'C:\\fixture\\agy.exe',
      HUB_CODEX_AUTH_AGY_SHA512: 'a'.repeat(128),
    },
    antigravityCheck,
    providerFetch,
  });
  const mobile = await mobilePage(f);
  await mobile.until(() => !mobile.elements.get('panel').hidden);
  assert.deepEqual(mobile.requests, ['/api/status']);
  assert.equal(antigravityCheck.mock.callCount(), 0);
  assert.doesNotMatch(mobile.html.text, /<(?:form|input|textarea)\b/);
  assert.match(mobile.html.text, /ログイン状態とサブスクリプションは Hub では未確認/);
  assert.match(mobile.html.text, /作業ディレクトリを分けるだけなら再ログインは不要です/);
  assert.match(mobile.html.text, /普段使う Windows ユーザーの資格情報を専用ユーザーや VM にコピーしない/);
  assert.match(mobile.html.text, /結果が不明な場合は、未ログインと判断せず/);
  assert.match(mobile.html.text, /<code>claude auth status<\/code>.*出力は Hub に送らない/);
  assert.ok(mobile.html.text.indexOf('<code>claude auth status</code>') <
    mobile.html.text.indexOf('id="claude-login-command"'));
  assert.ok(mobile.html.text.indexOf('id="gemini-account-check"') <
    mobile.html.text.indexOf('id="gemini-login-command"'));
  assert.equal([...mobile.html.text.matchAll(/<details>\s*<summary>未ログイン・期限切れを確認した場合、または別のアカウントを選ぶ場合<\/summary>/g)].length, 2);
  assert.match(mobile.html.text, /同じ Windows ユーザーの資格情報を再利用しました。独立したログインは未確認/);
  assert.match(mobile.html.text, /確認コードをコマンドを実行した端末に入力/);
  assert.match(mobile.html.text, /href="https:\/\/code\.claude\.com\/docs\/en\/cli-reference"/);
  assert.match(mobile.html.text, /href="https:\/\/antigravity\.google\/docs\/cli\/acp\/"/);
  const writeText = t.mock.fn(async () => {});
  mobile.window.navigator.clipboard = { writeText };
  for (const [provider, command] of [['claude', 'claude auth login'], ['gemini', 'agy acp --login']]) {
    assert.equal(mobile.elements.get(provider + '-target').textContent, target);
    assert.equal(mobile.elements.get(provider + '-login-command').textContent, command);
    await mobile.handlers.get(provider + '-login-copy:click')();
    assert.deepEqual([...writeText.mock.calls.at(-1).arguments], [command]);
    assert.equal(mobile.elements.get(provider + '-login-copy-result').textContent, 'コマンドをコピーしました。');
  }
  assert.deepEqual(mobile.requests, ['/api/status']);
  assert.equal(writeText.mock.callCount(), 2);
  mobile.window.navigator.clipboard = { async writeText() { throw new Error('clipboard unavailable'); } };
  await mobile.handlers.get('claude-login-copy:click')();
  assert.match(mobile.elements.get('claude-login-copy-result').textContent, /選択してコピー/);
  assert.deepEqual(mobile.requests, ['/api/status']);
  for (const provider of ['claude', 'gemini']) {
    assert.ok(mobile.html.text.indexOf(`id="${provider}-login-command"`) <
      mobile.html.text.indexOf(`id="${provider}-api-check"`));
    await mobile.handlers.get(provider + '-api-check:click')();
    assert.match(mobile.elements.get(provider + '-api-result').textContent, /設定が必要/);
    assert.equal(mobile.requests.at(-1), '/api/providers/' + provider + '/api');
  }
  const cases = [
    ['setup-required', /CLI の設定が必要です。ログイン状態は未確認/],
    ['auth-required', /ログインしてください/],
    ['account-verified', /クォータ照会で Google アカウントの認証を確認しました。独立したログインと実行権限は未確認/],
    ['account-response-unverified', /認証は未確認/],
    ['unavailable', /認証状態を確認できません/],
  ];
  for (const [state, message] of cases) {
    probeState = state;
    const before = mobile.requests.length;
    await mobile.handlers.get('gemini-account-check:click')();
    assert.match(mobile.elements.get('gemini-account-result').textContent, message);
    assert.deepEqual(mobile.requests.slice(before), ['/api/providers/gemini']);
  }
  assert.equal(providerFetch.mock.callCount(), 0);
  assert.equal(antigravityCheck.mock.callCount(), cases.length);
  assert.equal(f.children.length, 0);
});

test('Serve-only recovers the same pending attempt in a fresh Safari page without a key', async t => {
  const f = await fixture(t, { mode: 'serve-only', key: undefined });
  const first = await mobilePage(f);
  await first.until(() => !first.elements.get('panel').hidden);
  assert.equal(first.html.headers['set-cookie'], undefined);
  assert.equal(first.elements.has('unlock'), false);
  assert.equal(first.elements.get('return-address').textContent, origin + '/');
  assert.match(first.html.text, /コードを発行する前に、Safari アプリ/);
  assert.ok(first.html.text.includes(`href="${officialUrl}" target="_blank" rel="noopener noreferrer"`));
  assert.equal(first.elements.get('start').hidden, true);
  assert.equal(first.elements.get('reauth').hidden, true);
  assert.equal(f.children.length, 0);

  first.handlers.get('check:click')();
  await first.until(() => !first.elements.get('start').hidden);
  assert.equal(f.messages.filter(message => message.method === 'account/login/start').length, 0);
  first.handlers.get('start:click')();
  await first.until(() => first.elements.get('code').textContent === code);
  const waiting = await f.state('waiting');
  assert.equal(waiting.headers['cache-control'], 'no-store, max-age=0');
  assert.equal(waiting.headers['set-cookie'], undefined);
  assert.equal(first.elements.get('expiry').dateTime, new Date(waiting.data.expiresAt).toISOString());
  first.handlers.get('pagehide')();
  assert.equal(first.elements.get('code').textContent, '');

  const second = await mobilePage(f);
  await second.until(() => second.elements.get('code').textContent === code);
  const denied = await f.call('/api/status', { headers: { 'Tailscale-User-Login': 'other' } });
  assert.equal(denied.status, 403);
  assert.ok(!denied.text.includes(code));
  f.notify({ loginId: 'different-attempt', success: true });
  const third = await mobilePage(f);
  await third.until(() => third.elements.get('code').textContent === code);
  assert.deepEqual((await f.state('waiting')).data, waiting.data);
  assert.equal(f.children.length, 2);
  assert.equal(f.messages.filter(message => message.method === 'account/login/start').length, 1);
  const expiry = new Date(waiting.data.expiresAt).toISOString();
  for (const recovered of [second, third]) {
    assert.equal(recovered.elements.get('expiry').dateTime, expiry);
    assert.deepEqual(recovered.requests, ['/api/status']);
    assert.doesNotMatch(recovered.html.text, /TEST-0123|localStorage|sessionStorage|indexedDB/);
  }
  first.handlers.get('pageshow')();
  await first.until(() => first.elements.get('code').textContent === code);
  assert.deepEqual(first.requests, ['/api/status', '/api/check', '/api/start', '/api/status']);

  f.notify({ loginId: id, success: true }, signedIn);
  await f.state('auth-recognized');
  await second.timers[0]();
  assert.equal(second.elements.get('code').textContent, '');
  assert.equal(second.elements.get('expiry').textContent, '');
  assert.equal(second.elements.get('reauth').hidden, false);
  assert.equal(f.messages.filter(message => message.method === 'account/login/start').length, 1);
});

test('mobile page checks, manually starts and cancels against the same HTTP routes', async t => {
  const f = await fixture(t);
  const { elements, handlers, timers, until } = await mobilePage(f);
  await until(() => !elements.get('unlock').hidden);
  assert.equal(f.children.length, 0);
  elements.get('key').value = key;
  await handlers.get('unlock:submit')({ preventDefault() {} });
  assert.equal(elements.get('key').value, '');
  await until(() => !elements.get('panel').hidden);
  assert.equal(f.children.length, 0);
  handlers.get('check:click')();
  await until(() => !elements.get('start').hidden);
  handlers.get('start:click')();
  await until(() => elements.get('code').textContent === code);
  handlers.get('cancel:click')();
  await until(() => elements.get('status').textContent.includes('取り消しました'));
  assert.equal(elements.get('code').textContent, '');
  handlers.get('pagehide')();
  assert.equal(timers.length, 1);
});

test('mobile page keeps selection and copy focus across polls, then clears the completed challenge', async t => {
  const f = await fixture(t);
  await f.unlock();
  assert.equal((await f.call('/api/start')).data.state, 'waiting');
  const { html, elements, handlers, timers, document, window, selection, until } = await mobilePage(f);
  assert.match(html.text, /<code id="code" tabindex="0"><\/code>/);
  assert.match(html.text, /<button id="copy" type="button">コピー<\/button>/);
  const codeElement = elements.get('code');
  const button = elements.get('copy');
  const result = elements.get('copy-result');
  const challenge = elements.get('challenge');
  await until(() => codeElement.textContent === code);
  const visibilityWrites = challenge.visibilityWrites;
  const poll = timers[0];
  const click = handlers.get('copy:click');
  const textNode = codeElement.firstChild;
  const range = document.createRange();
  range.selectNodeContents(codeElement);
  selection.addRange(range);
  document.activeElement = button;

  const writes = [];
  let settle;
  window.navigator.clipboard = {
    writeText(value) {
      writes.push(value);
      return new Promise(resolve => { settle = resolve; });
    },
  };
  const copying = click();
  assert.deepEqual(writes, [code]); // Called before the click handler yields.
  for (let i = 0; i < 3; i++) {
    await poll();
    assert.equal(codeElement.firstChild, textNode);
    assert.equal(selection.range, range);
    assert.equal(document.activeElement, button);
    assert.equal(challenge.hidden, false);
    assert.equal(challenge.visibilityWrites, visibilityWrites);
    assert.equal(result.textContent, '');
  }
  settle();
  await copying;
  assert.match(result.textContent, /コピーしました/);

  for (const clipboard of [undefined, { writeText: async () => { throw new Error('denied'); } }]) {
    window.navigator.clipboard = clipboard;
    selection.removeAllRanges();
    await click();
    assert.match(result.textContent, /選択してコピー/);
    const fallbackRange = selection.range;
    assert.equal(fallbackRange.textNode, textNode);
    await poll();
    assert.equal(selection.range, fallbackRange);
    assert.equal(document.activeElement, button);
  }

  window.navigator.clipboard = { writeText: () => new Promise(resolve => { settle = resolve; }) };
  const pending = click();
  f.notify({ loginId: id, success: true }, signedIn);
  await f.state('auth-recognized');
  await poll();
  assert.match(elements.get('status').textContent, /認証を確認しました/);
  assert.equal(codeElement.textContent, '');
  assert.equal(selection.range, null);
  assert.equal(challenge.hidden, true);
  settle();
  await pending;
  assert.equal(result.textContent, '');
});
