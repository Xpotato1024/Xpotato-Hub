import assert from 'node:assert/strict';
import { request, Server } from 'node:http';
import { resolve } from 'node:path';
import { Duplex } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { PROVIDER_RELEASE_CATALOG } from '../local-runner/provider-release-catalog.mjs';
import { createProviderSetupPreview } from './provider-setup-cli.mjs';
import { authPreview } from './server.mjs';

const origin = 'https://fixture.example.ts.net';
const owner = 'owner@example.invalid';
const key = 'A'.repeat(43);
const release = PROVIDER_RELEASE_CATALOG.find(({ provider }) => provider === 'codex');
const executablePath = resolve('fixture-approved', 'codex.exe');
const identity = Object.freeze({
  runnerId: 'fixture-runner', endpointId: 'fixture-endpoint', profileId: 'fixture-profile',
  certificateFingerprint: 'fixture-certificate', executionIdentity: 'fixture-os-user',
  installMode: 'user', userDataDirectory: resolve('fixture-user-data'),
});
const releaseScope = { ...identity, provider: release.provider, version: release.version, digest: release.digest };
const configuration = { origin, owner, key };
const route = (action, provider = release.provider) => '/api/provider-setup/' + provider + '/' + action;

function runnerFixture() {
  const state = {
    registration: identity, execution: identity, setupGrant: true, accountGrant: false,
    approved: executablePath, verified: true, fileVersion: 1n, account: 'account-verified',
    reads: [], verifications: [], probes: [], grants: [], downloads: [],
  };
  const runnerContext = {
    readRegisteredIdentity: () => state.registration,
    readExecutionContext: () => state.execution,
    evaluateGrant(scope) {
      const { operation, ...binding } = scope;
      if (binding.provider !== release.provider) return false;
      state.grants.push(scope);
      assert.deepEqual(binding, releaseScope);
      if (operation === 'provider-setup') return state.setupGrant;
      return operation === 'provider-account-consent' && state.accountGrant;
    },
    readApprovedExecutable(request) {
      state.reads.push(request);
      return state.approved;
    },
    verifyExistingExecutable(request) {
      state.verifications.push(request);
      return state.verified;
    },
    async probeAccount(request) {
      state.probes.push(request);
      await state.duringProbe?.();
      return state.account;
    },
  };
  const runtime = {
    platform: 'win32', arch: 'x64',
    inspectPath(path, type) {
      assert.ok((path === executablePath && type === 'isFile') ||
        (path === identity.userDataDirectory && type === 'isDirectory'));
      return { dev: 1n, ino: type === 'isDirectory' ? 1n : 2n, size: 101n,
        mtimeNs: state.fileVersion, ctimeNs: state.fileVersion };
    },
    fetch(url) {
      state.downloads.push(url);
      throw new Error('Unexpected fixture download');
    },
  };
  return {
    state, runnerContext,
    create: () => createProviderSetupPreview({ ...configuration, runnerContext }, runtime),
  };
}

// Keep the HTTP parser and request handler in scope when TCP connects are restricted.
function memoryConnection(server, remoteAddress) {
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
    socket.setTimeout = () => socket;
    socket.setNoDelay = () => socket;
    socket.destroySoon = () => socket.end();
    return socket;
  }
  const client = endpoint();
  const host = endpoint();
  host.remoteAddress = remoteAddress;
  client.peer = host;
  host.peer = client;
  server.emit('connection', host);
  return client;
}

function session(server) {
  let cookie;
  function post(path, payload, headers = {}, remoteAddress = '127.0.0.1') {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    return new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', path, method: 'POST',
        createConnection: () => memoryConnection(server, remoteAddress),
        headers: {
          host: new URL(origin).host, origin, 'x-forwarded-proto': 'https',
          'tailscale-user-login': owner, 'content-type': 'application/json', connection: 'close',
          'content-length': Buffer.byteLength(body), ...(cookie ? { cookie } : {}), ...headers,
        },
      }, async res => {
        try {
          res.setEncoding('utf8');
          let text = '';
          for await (const chunk of res) text += chunk;
          resolve({ status: res.statusCode, body: JSON.parse(text), headers: res.headers });
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('Fixture HTTP request timed out')));
      req.end(body);
    });
  }
  return {
    post,
    async unlock() {
      const response = await post('/api/session', { key });
      assert.equal(response.status, 200);
      cookie = response.headers['set-cookie'][0].split(';')[0];
    },
    async result() {
      for (let attempt = 0; attempt < 100; attempt++) {
        const response = await post(route('status'));
        assert.equal(response.status, 200);
        if (response.body.state !== 'running') return response.body;
        await wait(10);
      }
      assert.fail('Provider setup did not settle');
    },
  };
}

async function start(t, fixture, preview = fixture.create()) {
  t.after(() => preview.stop());
  let server;
  const listen = Server.prototype.listen;
  const observed = t.mock.method(Server.prototype, 'listen', function (...args) {
    server = this;
    return Reflect.apply(listen, this, args);
  });
  try {
    const address = await preview.listen(0);
    assert.equal(address.family, 'IPv4');
    assert.equal(address.address, '127.0.0.1');
  } finally {
    observed.mock.restore();
  }
  return session(server);
}

test('setup is opt-in, loopback-bound, and requires the owner session', async t => {
  const legacy = authPreview({ ...configuration, target: identity.runnerId });
  t.after(() => legacy.stop());
  const legacyClient = session(legacy.server);
  await legacyClient.unlock();
  assert.equal((await legacyClient.post(route('plan'))).status, 404);

  const fixture = runnerFixture();
  const preview = fixture.create();
  await assert.rejects(preview.listen('fixture-socket'), /Invalid preview port/u);
  const client = await start(t, fixture, preview);
  assert.equal((await client.post(route('plan'))).status, 401);
  assert.equal((await client.post(route('plan'), undefined, { 'tailscale-user-login': 'other' })).status, 403);
  await client.unlock();
  assert.equal((await client.post(route('plan'), undefined, {}, '192.0.2.1')).status, 403);
  assert.equal((await client.post(route('plan'), undefined, { 'tailscale-funnel-request': 'true' })).status, 403);
  assert.equal((await client.post(route('plan'), undefined, { origin: 'https://other.invalid' })).status, 403);
  assert.deepEqual(fixture.state.reads, []);
  await preview.stop();
  await assert.rejects(preview.listen(0), { name: 'AbortError' });
});

test('startup fails closed for disabled, absent, or mismatched registration', () => {
  assert.throws(() => createProviderSetupPreview(configuration), Error);
  for (const overrides of [
    { registration: null }, { setupGrant: false },
    ...['executionIdentity', 'profileId', 'installMode', 'userDataDirectory'].map(field => ({
      execution: { ...identity, [field]: 'fixture-mismatch' },
    })),
  ]) {
    const fixture = runnerFixture();
    Object.assign(fixture.state, overrides);
    assert.throws(fixture.create, /context unavailable/u);
    assert.deepEqual(fixture.state.reads, []);
    assert.deepEqual(fixture.state.probes, []);
  }
});

test('revoked or changed registration and grant invalidate pending setup', async t => {
  for (const [name, overrides] of Object.entries({
    revokedRegistration: { registration: null },
    replacedCertificate: { registration: { ...identity, certificateFingerprint: 'fixture-rotated' } },
    revokedGrant: { setupGrant: false },
  })) {
    await t.test(name, async t => {
      const fixture = runnerFixture();
      const client = await start(t, fixture);
      await client.unlock();
      const plan = (await client.post(route('plan'))).body;
      assert.equal(plan.state, 'setup-plan');
      Object.assign(fixture.state, overrides);
      assert.equal((await client.post(route('confirm'), { token: plan.token, consent: true })).status, 202);
      assert.equal((await client.result()).state, 'setup-denied');
      assert.equal((await client.post(route('plan'))).body.state, 'setup-unavailable');
      assert.equal(fixture.state.reads.length, 1);
      assert.deepEqual(fixture.state.probes, []);
      assert.deepEqual(fixture.state.downloads, []);
    });
  }
});

test('only exact provider consent probes the approved local account binding', async t => {
  const fixture = runnerFixture();
  const { state } = fixture;
  const client = await start(t, fixture);
  await client.unlock();
  const plan = await client.post(route('plan'));
  assert.equal(plan.status, 200);
  const { token } = plan.body;
  assert.deepEqual(plan.body.plan, {
    runnerId: identity.runnerId, endpointId: identity.endpointId, profileId: identity.profileId,
    provider: release.provider, version: release.version, platform: release.platform, arch: release.arch,
    origin: release.origin, size: release.size, algorithm: release.algorithm, digest: release.digest,
    installMode: 'user', cli: 'installed',
  });
  assert.equal((await client.result()).token, undefined);
  const injected = {
    executionIdentity: 'fixture-browser-identity', executablePath: 'fixture-browser-path',
    command: 'fixture-browser-command', secret: 'fixture-browser-secret',
  };
  for (const [field, value] of Object.entries(injected)) {
    assert.equal((await client.post(route('plan'), { [field]: value })).status, 400);
    assert.equal((await client.post(route('confirm'), { token, consent: true, [field]: value })).status, 400);
  }
  assert.equal((await client.post(route('confirm'), { token, consent: 'true' })).status, 400);
  assert.equal((await client.post(route('confirm'), { token: 'B'.repeat(43), consent: true })).status, 409);
  assert.equal((await client.post(route('confirm', 'anthropic'), { token, consent: true })).status, 409);
  assert.deepEqual(state.probes, []);

  assert.equal((await client.post(route('confirm'), { token, consent: false })).body.state, 'declined');
  assert.equal((await client.post(route('confirm'), { token, consent: true })).status, 409);
  assert.deepEqual(state.probes, []);
  const replacement = (await client.post(route('plan'))).body.token;
  assert.equal((await client.post(route('confirm'), { token: replacement, consent: true })).status, 202);
  const installed = await client.result();
  assert.equal(installed.state, 'account-consent-required');
  assert.equal(installed.cli, 'reused');
  assert.notEqual(installed.token, replacement);
  assert.deepEqual(installed.plan, plan.body.plan);
  assert.equal((await client.post(route('confirm'), { token: replacement, consent: true })).status, 409);

  const binding = { provider: release.provider, identity };
  assert.deepEqual(state.reads, Array(3).fill(binding));
  assert.deepEqual(state.verifications, Array(3).fill({ ...binding, executablePath, release }));
  assert.deepEqual(state.probes, []);
  assert.ok(state.grants.some(grant => grant.operation === 'provider-setup'));
  assert.ok(state.grants.some(grant => grant.operation === 'provider-account-consent'));
  for (const grant of state.grants) assert.deepEqual(grant, { ...releaseScope, operation: grant.operation });
  assert.deepEqual(state.downloads, []);
});

test('account continuation requires its own consent and live exact grant', async t => {
  const fixture = runnerFixture();
  const { state } = fixture;
  state.account = 'auth-required';
  const client = await start(t, fixture);
  await client.unlock();
  for (const accountGrant of [false, true]) {
    state.accountGrant = accountGrant;
    const plan = (await client.post(route('plan'))).body;
    assert.equal((await client.post(route('confirm'), { token: plan.token, consent: true })).status, 202);
    const account = await client.result();
    assert.equal(account.state, 'account-consent-required');
    assert.notEqual(account.token, plan.token);
    assert.equal((await client.post(route('account'), { token: plan.token, consent: true })).status, 409);
    assert.equal((await client.post(route('account'), {
      token: account.token, consent: true, secret: 'fixture-browser-secret',
    })).status, 400);
    const before = state.probes.length;
    assert.equal((await client.post(route('account'), { token: account.token, consent: true })).status, 202);
    const result = await client.result();
    assert.equal(result.state, accountGrant ? 'official-account-flow' : 'setup-denied');
    assert.equal(result.flow, accountGrant ? 'codex-chatgpt-device-code' : undefined);
    assert.equal(state.probes.length, before + Number(accountGrant));
    assert.equal((await client.post(route('account'), { token: account.token, consent: true })).status, 409);
  }
  assert.ok(state.grants.some(grant => grant.operation === 'provider-account-consent'));
  assert.deepEqual(state.downloads, []);
});

test('unverified or changed executable cannot yield a verified account', async t => {
  const fixture = runnerFixture();
  const { state } = fixture;
  const client = await start(t, fixture);
  await client.unlock();
  state.verified = false;
  assert.equal((await client.post(route('plan'))).body.state, 'setup-unavailable');
  state.verified = true;
  const plan = (await client.post(route('plan'))).body;
  state.fileVersion++;
  assert.equal((await client.post(route('confirm'), { token: plan.token, consent: true })).status, 202);
  assert.equal((await client.result()).state, 'cli-unavailable');
  assert.deepEqual(state.probes, []);

  const changedApproval = (await client.post(route('plan'))).body;
  state.approved = resolve('fixture-replacement', 'codex.exe');
  assert.equal((await client.post(route('confirm'), { token: changedApproval.token, consent: true })).status, 202);
  assert.equal((await client.result()).state, 'cli-unavailable');
  assert.deepEqual(state.probes, []);

  state.approved = executablePath;
  const next = (await client.post(route('plan'))).body;
  state.accountGrant = true;
  state.duringProbe = () => { state.fileVersion++; };
  assert.equal((await client.post(route('confirm'), { token: next.token, consent: true })).status, 202);
  assert.equal((await client.result()).state, 'account-unknown');
  assert.equal(state.probes.length, 1);
  assert.deepEqual(state.downloads, []);
});

test('probe results keep private output local and are discarded after live revocation', async t => {
  const fixture = runnerFixture();
  const { state } = fixture;
  const client = await start(t, fixture);
  await client.unlock();

  state.accountGrant = true;
  state.account = { state: 'account-verified', secret: 'fixture-local-secret' };
  const plan = (await client.post(route('plan'))).body;
  assert.equal((await client.post(route('confirm'), { token: plan.token, consent: true })).status, 202);
  assert.deepEqual(await client.result(), { state: 'account-unknown', cli: 'reused', plan: plan.plan });

  state.account = 'account-verified';
  state.duringProbe = () => { state.registration = null; };
  const next = (await client.post(route('plan'))).body;
  assert.equal((await client.post(route('confirm'), { token: next.token, consent: true })).status, 202);
  assert.deepEqual(await client.result(), { state: 'setup-denied', plan: next.plan });
  assert.equal(state.probes.length, 2);
  assert.deepEqual(state.downloads, []);
});
