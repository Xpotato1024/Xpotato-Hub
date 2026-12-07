import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { Agent } from 'node:https';
import { Server } from 'node:net';
import { isAbsolute, join, parse } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { connect as tlsConnect } from 'node:tls';
import { PROVIDER_OBSERVATION_MAX_AGE_MS } from '../local-runner/provider-observations.mjs';
import { PROVIDER_RELEASE_CATALOG } from '../local-runner/provider-release-catalog.mjs';
import { openHub } from '../local-runner/storage.mjs';
import { createRunnerServer, runnerRequest } from '../local-runner/transport.mjs';
import { startRegisteredProviderPreview } from './provider-registered-launch.mjs';

const openssl = process.env.HUB_PILOT_OPENSSL ?? 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const fixtureSupported = process.platform === 'win32' && process.arch === 'x64' &&
  isAbsolute(openssl) && existsSync(openssl);
const root = process.env.HUB_PILOT_TEST_ROOT;
const launchError = { message: 'Registered provider preview unavailable' };
const release = PROVIDER_RELEASE_CATALOG.find(entry => entry.provider === 'codex');
const setupPath = '/api/provider-setup/codex/';

function certificate() {
  const output = execFileSync(openssl, ['req', '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-days', '1',
    '-subj', '/CN=registered-preview-fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', '-', '-out', '-'], { encoding: 'utf8', timeout: 5000, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    cert: output.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)[0],
    key: output.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/u)[0],
  };
}

// Intentional in-memory socket fixture for sandboxed hosts. The Runner still
// negotiates real TLS and goes through runnerRequest and createRunnerServer.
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
    socket.setTimeout = () => socket;
    socket.setNoDelay = () => socket;
    socket.destroySoon = () => socket.end();
    socket.remoteAddress = '127.0.0.1';
    return socket;
  }
  const client = endpoint();
  const peer = endpoint();
  client.peer = peer;
  peer.peer = client;
  server.emit('connection', peer);
  return client;
}

async function fixture(t, disk = false) {
  const client = certificate();
  const serverTls = certificate();
  const x509 = new X509Certificate(client.cert);
  const fingerprint = x509.fingerprint256;
  const validFrom = Date.parse(x509.validFrom);
  const validTo = Date.parse(x509.validTo);
  if (disk) assert.ok(isAbsolute(root));
  const directory = disk ? mkdtempSync(join(realpathSync.native(root), 'registered-provider-')) : 'C:\\r1-fixture';
  const dbPath = join(directory, 'queue.sqlite');
  const executable = join(directory, 'codex.exe');
  const grantPath = join(directory, 'provider-setup-grants.json');
  const ownerId = 'fixture-owner';
  const execution = {
    executionIdentity: 'S-1-5-21-1000', profileId: 'fixture-profile',
    installMode: 'user', userDataDirectory: join(directory, 'data'),
  };
  const identity = {
    ...execution, runnerId: 'fixture-runner', endpointId: 'fixture-endpoint', certificateFingerprint: fingerprint,
  };
  const sideEffects = { probes: 0, executableReads: 0 };
  const state = { trusted: true, grantTrusted: true, sid: execution.executionIdentity, grantedBy: ownerId };
  if (disk) {
    mkdirSync(execution.userDataDirectory);
    writeFileSync(executable, 'fixture text, never executed');
  }
  const clock = () => state.time ?? Date.now();
  const hub = openHub(disk ? dbPath : ':memory:', clock);
  const server = createRunnerServer(hub, serverTls);
  const runnerAgent = new Agent({ maxCachedSessions: 0 });
  runnerAgent.createConnection = options => tlsConnect({ ...options, socket: memoryConnection(server) });
  t.after(async () => {
    runnerAgent.destroy();
    await new Promise(resolve => server.close(resolve));
    hub.close();
    if (disk) {
      for (const path of [grantPath, executable, dbPath]) unlinkSync(path);
      rmdirSync(execution.userDataDirectory);
      rmdirSync(directory);
    }
  });
  const runnerTls = { ...client, ca: serverTls.cert, url: 'https://127.0.0.1:4187' };
  const config = {
    enabled: true, origin: 'https://fixture.example.ts.net', owner: 'fixture@example.invalid', key: 's'.repeat(43), port: 0,
    expectedIdentity: identity, expectedExecution: execution, runnerTls, dbPath, protectedDirectory: directory,
    grantOwnerId: ownerId, windowsDirectory: 'C:\\Windows', codexHome: join(directory, 'codex-home'),
    userProfile: join(directory, 'profile'), appData: join(directory, 'roaming'), localAppData: join(directory, 'local'),
    // Intentional fixture attestations. These paths and fake CLI carry no real OS trust.
    verifyLaunchBoundary: () => state.trusted,
    verifyOwnerDirectory(path, file, owner) {
      assert.deepEqual([path, file, owner], [directory, grantPath, ownerId]);
      return state.grantTrusted;
    },
    readApprovedExecutable() {
      sideEffects.executableReads++;
      return executable;
    },
    verifyExistingExecutable: input => !state.cliUnverified && input.executablePath === executable && input.release === release,
  };
  const approval = operation => ({
    scope: { ...identity, provider: release.provider, version: release.version, digest: release.digest, operation },
    state: 'active', grantedBy: state.grantedBy, expiresAtMs: clock() + 60_000,
  });
  if (disk) writeFileSync(grantPath, JSON.stringify({
    schemaVersion: 1, grants: [approval('provider-setup'), approval('provider-account-consent')],
  }));

  const options = {
    runnerAgent, clock,
    windowsOptions: {
      run(path, args, options) {
        assert.equal(path, join(config.windowsDirectory, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
        assert.equal(args[3], '-EncodedCommand');
        assert.equal(options.shell, false);
        assert.equal(options.env.HUB_RUNNER_USER_DATA_DIRECTORY, execution.userDataDirectory);
        return { signal: null, status: 0, stdout: Buffer.from(state.sid), stderr: Buffer.alloc(0) };
      },
      stat: disk ? lstatSync : () => ({ dev: 1n, ino: 2n, isDirectory: () => true }),
      realpath: disk ? realpathSync.native : path => path,
    },
    spawnImpl(path, args, options) {
      sideEffects.probes++;
      assert.equal(path, executable);
      assert.deepEqual(args, ['login', 'status']);
      assert.equal(options.shell, false);
      assert.equal(options.cwd, parse(executable).root);
      assert.equal(options.env.CODEX_HOME, config.codexHome);
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      if (state.holdProbe) {
        child.kill = signal => state.killedProbe.resolve(signal);
        state.holdProbe.resolve();
        return child;
      }
      queueMicrotask(() => {
        child.stderr.end('Logged in using ChatGPT\n');
        child.emit('close', 0, null);
      });
      return child;
    },
  };
  if (!disk) Object.assign(options, {
    // Intentional in-memory substitutes for hosts without a registered scratch directory.
    // The optional disk fixture uses the production SQLite and grant file readers.
    registrationReader(input) {
      assert.deepEqual(input, { dbPath, runner: identity.runnerId, fingerprint, certificate: client.cert });
      return () => hub.status({ fingerprint, validFrom, validTo });
    },
    grantLookup: ({ verifyOwnerDirectory }) => scope => verifyOwnerDirectory(directory) ? approval(scope.operation) : null,
    inspectPath: () => ({ dev: 1n, ino: 3n, size: 7n, mtimeNs: 1n, ctimeNs: 1n }),
  });

  const invite = hub.invite(identity.runnerId);
  const pending = await runnerRequest(runnerTls, 'join', { token: invite.token }, runnerAgent);
  assert.equal(pending.state, 'pending');
  return { config, options, sideEffects, state, hub, validTo,
    approve: () => hub.approve(identity.runnerId, fingerprint),
  };
}

function post(server, config, path, body, cookie, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', path, method: 'POST', createConnection: () => memoryConnection(server),
      signal: AbortSignal.timeout(5000),
      headers: { Host: new URL(config.origin).host, Origin: config.origin, 'X-Forwarded-Proto': 'https',
        'Tailscale-User-Login': config.owner, 'Content-Type': 'application/json', Connection: 'close',
        'Content-Length': Buffer.byteLength(payload), ...(cookie && { Cookie: cookie }), ...headers },
    }, async res => {
      try {
        res.setEncoding('utf8');
        let text = '';
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined,
          cookie: res.headers['set-cookie']?.[0].split(';')[0] });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function start(t, config, options) {
  let server;
  const listen = Server.prototype.listen;
  const observed = t.mock.method(Server.prototype, 'listen', function (...args) {
    server = this;
    return Reflect.apply(listen, this, args);
  });
  try {
    const preview = await startRegisteredProviderPreview(config, options);
    t.after(() => preview.stop());
    assert.equal(preview.address.address, '127.0.0.1');
    return { preview, send: (path, body, cookie, headers) => post(server, config, path, body, cookie, headers) };
  } finally {
    observed.mock.restore();
  }
}

test('registered startup is disabled by default and requires real trust inputs', async () => {
  await assert.rejects(startRegisteredProviderPreview(), launchError);
  await assert.rejects(startRegisteredProviderPreview({ enabled: true, port: 0 }), launchError);
});

for (const disk of [false, true]) {
  test(`exact active Runner starts on loopback with ${disk ? 'real disk readers' : 'explicit in-memory fixtures'}`, {
    skip: !fixtureSupported || (disk && !root),
  }, async t => {
    const { config, options, approve, state, sideEffects, hub } = await fixture(t, disk);
    approve();
    if (disk) {
      const expired = Date.parse(new X509Certificate(config.runnerTls.cert).validTo);
      await assert.rejects(startRegisteredProviderPreview(config, { ...options, clock: () => expired }), launchError);
    }
    const { preview, send } = await start(t, config, options);
    const { readProviderObservation } = preview;
    const target = { runnerId: 'fixture-runner', endpointId: 'fixture-endpoint', profileId: 'fixture-profile',
      provider: release.provider };
    assert.deepEqual((await send(setupPath + 'plan')).body, { error: 'owner-session-required' });
    assert.equal((await send('/api/session', { key: config.key }, undefined,
      { 'Tailscale-User-Login': 'other@example.invalid' })).status, 403);
    const session = await send('/api/session', { key: config.key });
    assert.equal(session.status, 200);
    assert.match(session.cookie, /^__Host-hub-codex-trial=[A-Za-z0-9_-]{43}$/u);
    const { cookie } = session;
    const plan = await send(setupPath + 'plan', undefined, cookie);
    const { version, provider, platform, arch, origin, size, algorithm, digest } = release;
    assert.equal(plan.status, 200);
    assert.match(plan.body.token, /^[A-Za-z0-9_-]{43}$/u);
    assert.deepEqual(plan.body, {
      state: 'setup-plan', token: plan.body.token,
      plan: { runnerId: 'fixture-runner', endpointId: 'fixture-endpoint', profileId: 'fixture-profile',
        version, provider, platform, arch, origin, size, algorithm, digest, installMode: 'user', cli: 'installed' },
    });

    assert.equal((await send(setupPath + 'recheck', {
      executable: 'C:\\injected.exe', key: 'injected', url: 'https://other.invalid',
    }, cookie)).status, 400);
    for (const route of ['/api/start', '/api/providers/gemini/api', setupPath + 'confirm', setupPath + 'account']) {
      assert.equal((await send(route, undefined, cookie)).status, 404);
    }
    assert.equal(sideEffects.probes, 0);
    assert.equal(readProviderObservation(target), null);
    state.time = options.clock();
    const checkedAt = state.time;
    assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'account-verified' });
    const expectedObservation = {
      ...target, version, installation: 'installed', installationObservedAtMs: checkedAt,
      account: 'account-verified', accountObservedAtMs: checkedAt,
    };
    assert.deepEqual(readProviderObservation(target), expectedObservation);
    assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'account-verified' });
    assert.deepEqual(readProviderObservation(target), expectedObservation);
    state.sid = 'S-1-5-21-2000';
    assert.equal(readProviderObservation(target), null);
    assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'setup-denied' });
    state.sid = config.expectedExecution.executionIdentity;
    state.trusted = false;
    assert.equal(readProviderObservation(target), null);
    assert.equal((await send(setupPath + 'recheck', undefined, cookie)).status, 403);
    state.trusted = true;
    state.grantTrusted = false;
    assert.equal(readProviderObservation(target), null);
    assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'setup-denied' });
    state.grantTrusted = true;
    assert.deepEqual(readProviderObservation(target), expectedObservation);
    state.cliUnverified = true;
    assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'setup-denied' });
    assert.equal(readProviderObservation(target), null);
    state.cliUnverified = false;
    assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'account-verified' });
    assert.deepEqual(readProviderObservation(target), expectedObservation);
    if (!disk) {
      state.time += PROVIDER_OBSERVATION_MAX_AGE_MS;
      assert.equal(readProviderObservation(target), null);
      assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'account-verified' });
      assert.equal(readProviderObservation(target).account, 'account-verified');
    }
    hub.revoke(config.expectedIdentity.runnerId);
    assert.equal(readProviderObservation(target), null);
    assert.deepEqual((await send(setupPath + 'plan', undefined, cookie)).body, { state: 'setup-unavailable' });
    assert.equal(sideEffects.probes, disk ? 3 : 4);
  });
}

test('pending, mismatched, and untrusted fixtures never bind the preview or inspect a CLI', {
  skip: !fixtureSupported,
}, async t => {
  const { config, options, approve, state, sideEffects, validTo } = await fixture(t);
  const listen = t.mock.method(Server.prototype, 'listen', () => { throw new Error('Unexpected listener'); });
  const reject = overrides => assert.rejects(startRegisteredProviderPreview({ ...config, ...overrides }, options), launchError);
  await reject({});
  approve();
  await reject({ enabled: false });
  await reject({ verifyLaunchBoundary: undefined });
  await reject({ verifyLaunchBoundary: () => Promise.resolve(true) });
  await reject({ verifyOwnerDirectory: undefined });
  await reject({ verifyOwnerDirectory: () => false });
  await reject({ runnerTls: { ...config.runnerTls, url: 'https://192.0.2.1' } });
  await reject({ runnerTls: { ...config.runnerTls, ca: config.runnerTls.cert } });
  await reject({ expectedIdentity: { ...config.expectedIdentity, certificateFingerprint: 'AA:'.repeat(31) + 'AA' } });
  await reject({ expectedIdentity: { ...config.expectedIdentity, runnerId: 'other-runner' } });
  await reject({ expectedExecution: { ...config.expectedExecution, profileId: 'other-profile' } });
  await reject({ expectedIdentity: { ...config.expectedIdentity, userDataDirectory: 'C:\\other-data' } });
  state.sid = 'S-1-5-21-2000';
  await reject({});
  state.sid = config.expectedExecution.executionIdentity;
  state.grantedBy = 'different-owner';
  await reject({});
  state.grantedBy = config.grantOwnerId;
  state.time = validTo;
  await reject({});
  assert.equal(listen.mock.callCount(), 0);
  assert.deepEqual(sideEffects, { probes: 0, executableReads: 0 });
});

test('stop cancels a native status probe before the preview closes', {
  skip: !fixtureSupported, timeout: 8000,
}, async t => {
  const { config, options, approve, state } = await fixture(t);
  approve();
  const { preview, send } = await start(t, config, options);
  const { cookie } = await send('/api/session', { key: config.key });
  state.holdProbe = Promise.withResolvers();
  state.killedProbe = Promise.withResolvers();
  const recheck = send(setupPath + 'recheck', undefined, cookie).catch(error => error);
  await state.holdProbe.promise;
  await preview.stop();
  assert.equal(await state.killedProbe.promise, 'SIGKILL');
  const result = await recheck;
  assert.notEqual(result.body?.state, 'account-verified');
  const { runnerId, endpointId, profileId } = config.expectedIdentity;
  assert.equal(preview.readProviderObservation({ runnerId, endpointId, profileId, provider: release.provider }), null);
});
