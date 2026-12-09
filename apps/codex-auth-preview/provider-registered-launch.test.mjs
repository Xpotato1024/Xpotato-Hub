import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { Agent } from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Server } from 'node:net';
import { isAbsolute, join, parse } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { connect as tlsConnect } from 'node:tls';
import { createInstalledHubStartup } from '../local-hub/registered-review-lifecycle.mjs';
import { createServer } from '../local-hub/server.mjs';
import { NativeProbeCleanupError } from '../local-runner/provider-native-account-probes.mjs';
import { PROVIDER_OBSERVATION_MAX_AGE_MS } from '../local-runner/provider-observations.mjs';
import { PROVIDER_RELEASE_CATALOG } from '../local-runner/provider-release-catalog.mjs';
import { openHub } from '../local-runner/storage.mjs';
import { createRunnerServer, runnerRequest } from '../local-runner/transport.mjs';
import { observeRegisteredProvider, startRegisteredProviderPreview } from './provider-registered-launch.mjs';
import { authPreview } from './server.mjs';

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
    socket.localPort = server.address()?.port;
    return socket;
  }
  const client = endpoint();
  const peer = endpoint();
  client.peer = peer;
  peer.peer = client;
  server.emit('connection', peer);
  return client;
}

async function fixture(t, disk = false, installed = false) {
  const client = certificate();
  const serverTls = certificate();
  const x509 = new X509Certificate(client.cert);
  const fingerprint = x509.fingerprint256;
  const validFrom = Date.parse(x509.validFrom);
  const validTo = Date.parse(x509.validTo);
  if (disk) assert.ok(isAbsolute(root));
  const applicationRoot = 'C:\\fixture-apps\\hub';
  const directory = disk ? mkdtempSync(join(realpathSync.native(root), 'registered-provider-'))
    : installed ? join(applicationRoot, 'provider-authority') : 'C:\\r1-fixture';
  const dbPath = join(directory, 'queue.sqlite');
  const executable = join(directory, 'codex.exe');
  const grantPath = join(directory, 'provider-setup-grants.json');
  const ownerId = 'fixture-owner';
  const execution = {
    executionIdentity: 'S-1-5-21-10-20-30-1000', profileId: 'fixture-profile',
    installMode: 'user', userDataDirectory: installed ? directory : join(directory, 'data'),
  };
  const identity = {
    ...execution, runnerId: 'fixture-runner', endpointId: 'fixture-endpoint', certificateFingerprint: fingerprint,
  };
  const sideEffects = { probes: 0, executableReads: 0 };
  const state = { trusted: true, grantTrusted: true, sid: execution.executionIdentity, grantedBy: ownerId,
    bindingReads: 0, registrationReads: 0 };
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
    applicationRoot, expectedOwnerSid: execution.executionIdentity,
    grantOwnerId: ownerId, windowsDirectory: 'C:\\Windows', codexHome: join(directory, 'codex-home'),
    userProfile: join(directory, 'profile'), appData: join(directory, 'roaming'), localAppData: join(directory, 'local'),
    // Intentional fixture attestations. These paths and fake CLI carry no real OS trust.
    verifyLaunchBoundary: () => state.trusted,
    verifyOwnerDirectory(path, file, owner) {
      assert.deepEqual([path, file, owner], [directory, grantPath, ownerId]);
      return state.grantTrusted;
    },
    readApprovedExecutable({ provider }) {
      sideEffects.executableReads++;
      if (provider === release.provider) return executable;
      return installed ? join(directory, provider === 'anthropic' ? 'claude.exe' : 'agy.exe') : null;
    },
    verifyExistingExecutable(input) {
      state.afterExecutableVerification?.();
      return !state.cliUnverified && (installed || (input.executablePath === executable && input.release === release));
    },
  };
  const approval = (operation, { provider, version, digest } = release) => ({
    scope: { ...identity, provider, version, digest, operation },
    state: (provider === release.provider ? state.revokedGrant : state.revokedOtherGrant) === operation ? 'revoked' : 'active',
    grantedBy: state.grantedBy, expiresAtMs: clock() + 60_000,
  });
  if (disk) writeFileSync(grantPath, JSON.stringify({
    schemaVersion: 1, grants: [approval('provider-setup'), approval('provider-account-consent')],
  }));

  const options = {
    runnerAgent, clock,
    ownerBindingWindowsOptions: {
      async run(_executable, _args, input) {
        state.bindingReads++;
        if (state.bindingUnavailable) throw new Error('Fixture owner binding unavailable');
        const [sid, ...paths] = Buffer.from(input.trim(), 'base64').toString('utf8').split('\n');
        assert.equal(sid, config.expectedOwnerSid);
        assert.equal(paths.at(-1), join(config.applicationRoot, 'provider-owner-binding.json'));
        const binding = { schemaVersion: 1, runnerId: identity.runnerId, endpointId: identity.endpointId,
          profileId: state.bindingProfile ?? identity.profileId };
        const entries = paths.map((path, index) => {
          const leaf = index === paths.length - 1;
          const daclProtected = index >= paths.length - 2;
          const ownerSid = daclProtected ? sid : 'S-1-5-18';
          return { path, kind: leaf ? 'file' : 'directory', ownerSid, reparsePoint: false,
            daclProtected, daclCanonical: true, aces: [{ type: 'allow', sid: ownerSid, mask: 0x001f01ff, flags: 0 }],
            ...(leaf && { payload: Buffer.from(JSON.stringify(binding)).toString('base64') }) };
        });
        return Buffer.from(JSON.stringify({ fixedLocalVolume: true, entries }));
      },
    },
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
      if (installed && path !== executable) {
        const claude = path === join(directory, 'claude.exe');
        assert.equal(path, join(directory, claude ? 'claude.exe' : 'agy.exe'));
        assert.deepEqual(args, claude ? ['auth', 'status'] : ['usage', '--json']);
        assert.equal(options.shell, false);
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
        queueMicrotask(() => {
          if (claude) child.stdout.end(JSON.stringify({ loggedIn: true, authMethod: state.claudeAuth ?? 'claude.ai',
            apiProvider: 'firstParty', subscriptionType: 'pro', email: 'fixture-private@example.invalid' }));
          else child.stderr.end('Authentication required\n');
          child.emit('close', claude ? 0 : 1, null);
        });
        return child;
      }
      assert.equal(path, executable);
      assert.deepEqual(args, ['login', 'status']);
      assert.equal(options.shell, false);
      assert.equal(options.cwd, parse(executable).root);
      assert.equal(options.env.CODEX_HOME, config.codexHome);
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      if (state.holdProbe) {
        child.pid = 123;
        child.kill = signal => {
          state.killedProbe.resolve(signal);
          return true;
        };
        state.holdProbe.resolve(child);
        return child;
      }
      queueMicrotask(() => {
        state.beforeProbeResult?.();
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
      return () => {
        state.registrationReads++;
        return state.replacementRegistration ?? hub.status({ fingerprint, validFrom, validTo });
      };
    },
    grantLookup: ({ verifyOwnerDirectory }) => scope => {
      const approved = installed || (state.approveOtherProvider && scope.provider === 'anthropic')
        ? PROVIDER_RELEASE_CATALOG.find(entry => entry.provider === scope.provider) : release;
      return verifyOwnerDirectory(directory) ? approval(scope.operation, approved) : null;
    },
    inspectPath: (_path, _kind, { optional } = {}) => optional ? null
      : { dev: 1n, ino: 3n, size: 7n, mtimeNs: 1n, ctimeNs: 1n },
  });

  const invite = hub.invite(identity.runnerId);
  const pending = await runnerRequest(runnerTls, 'join', { token: invite.token }, runnerAgent);
  assert.equal(pending.state, 'pending');
  return { config, options, sideEffects, state, hub, validTo,
    approve: () => hub.approve(identity.runnerId, fingerprint),
  };
}

function httpResponse(port, socketServer, path, { method = 'GET', payload = '', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method,
      ...(socketServer && { createConnection: () => memoryConnection(socketServer) }),
      signal: AbortSignal.timeout(5000),
      headers: { Connection: 'close', ...headers },
    }, async res => {
      try {
        res.setEncoding('utf8');
        let text = '';
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode, headers: res.headers, text });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function post(port, socketServer, config, path, body, cookie, headers) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const response = await httpResponse(port, socketServer, path, {
    method: 'POST', payload,
    headers: { Host: new URL(config.origin).host, Origin: config.origin, 'X-Forwarded-Proto': 'https',
      'Tailscale-User-Login': config.owner, 'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload), ...(cookie && { Cookie: cookie }), ...headers },
  });
  return { status: response.status, body: response.text ? JSON.parse(response.text) : undefined,
    cookie: response.headers['set-cookie']?.[0].split(';')[0] };
}

test('verified owner issues one local Codex login authorization for the pinned Runner and profile', {
  skip: !fixtureSupported, timeout: 15_000,
}, async t => {
  const tls = certificate();
  const client = certificate();
  const replacement = certificate();
  let now = Date.now();
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  const enroll = (runner, credentials, approve) => {
    const cert = new X509Certificate(credentials.cert);
    const identity = { fingerprint: cert.fingerprint256, validFrom: Date.parse(cert.validFrom), validTo: Date.parse(cert.validTo) };
    hub.join(identity, hub.invite(runner).token);
    if (approve) hub.approve(runner, identity.fingerprint);
    return identity.fingerprint;
  };
  const target = { runnerId: 'fixture-runner', endpointId: 'fixture-endpoint', profileId: 'fixture-profile',
    certificateFingerprint: enroll('fixture-runner', client, false) };
  const runner = (options, remoteAddress = '127.0.0.1') => {
    const server = createRunnerServer(hub, tls, options);
    // Duplex sockets have no native address for TLS to report.
    server.prependListener('secureConnection', socket => Object.defineProperties(socket, {
      localAddress: { value: '127.0.0.1' }, remoteAddress: { value: remoteAddress },
    }));
    const agent = new Agent({ maxCachedSessions: 0 });
    agent.createConnection = args => tlsConnect({ ...args, socket: memoryConnection(server) });
    t.after(async () => {
      agent.destroy();
      await new Promise(resolve => server.close(resolve));
    });
    return (action, credentials = client, body = {}) => runnerRequest({ ...credentials, ca: tls.cert,
      url: 'https://127.0.0.1:4187' }, action, body, agent);
  };
  const claimAction = 'codex-login-claim';
  const call = runner({ correctionOnly: true, syntheticCodexLoginTarget: target });
  const claim = () => call(claimAction);
  const denied = promise => assert.rejects(promise, { status: 403 });
  const path = '/api/codex-login-intent';
  const config = { origin: 'https://fixture.example.ts.net', owner: 'fixture@example.invalid', key: 's'.repeat(43),
    target: target.runnerId, spawnChild: t.mock.fn(() => { throw new Error('Unexpected provider launch'); }) };
  const preview = authPreview({ ...config,
    issueSyntheticCodexLoginIntent: deadline => hub.issueCodexLoginIntent(target, deadline) });
  const defaultPreview = authPreview(config);
  t.after(() => Promise.all([preview.stop(), defaultPreview.stop()]));
  const send = (route, body, cookie, headers) => post(4186, preview.server, config, route, body, cookie, headers);

  assert.equal((await post(4186, defaultPreview.server, config, path)).status, 404);
  await assert.rejects(runner({ correctionOnly: true })(claimAction), { status: 404 });
  assert.equal((await send(path)).status, 401);
  const { status, cookie } = await send('/api/session', { key: config.key });
  assert.equal(status, 200);
  assert.ok(cookie);
  const issue = async () => (await send(path, undefined, cookie)).status;
  assert.equal((await send(path, undefined, cookie, { 'Tailscale-User-Login': 'other@example.invalid' })).status, 403);
  assert.equal((await send(path, undefined, cookie, { Origin: 'https://other.example.invalid' })).status, 403);
  assert.equal((await send(path, { profileId: target.profileId }, cookie)).status, 400);
  assert.equal(await issue(), 409); // Pending enrollment.
  hub.approve(target.runnerId, target.certificateFingerprint);
  assert.equal(await issue(), 409); // No profile binding yet.
  hub.bindWindowsProviderTarget(target.runnerId, target.certificateFingerprint, target.endpointId, target.profileId);
  await denied(claim()); // No intent yet.
  assert.deepEqual(await send(path, undefined, cookie), { status: 202, body: { accepted: true }, cookie: undefined });
  assert.equal(await issue(), 409); // A duplicate POST does not extend the window.
  await assert.rejects(runner({ syntheticCodexLoginTarget: target }, '192.0.2.1')(claimAction), { status: 404 });
  await assert.rejects(call(claimAction, {}), { status: 401 });
  await denied(call(claimAction, replacement)); // Same subject, different certificate.
  enroll('other-runner', replacement, true);
  await denied(call(claimAction, replacement)); // Another active registration.
  await denied(runner({ correctionOnly: true, syntheticCodexLoginTarget: { ...target, profileId: 'replacement-profile' } })(claimAction));
  await assert.rejects(call(claimAction, client, { profileId: target.profileId }), { status: 400 });
  await denied(call('claim')); // The auth operation grants no generic work.
  const results = await Promise.allSettled([claim(), claim()]);
  assert.deepEqual(results.filter(result => result.status === 'fulfilled').map(result => result.value), [{ authorized: true }]);
  assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason.status), [403]);
  await denied(claim());

  assert.equal(await issue(), 202);
  now += 60_000;
  await denied(claim());
  assert.equal(await issue(), 202);
  hub.revoke(target.runnerId);
  await denied(claim());
  assert.equal(await issue(), 409);
  assert.equal(config.spawnChild.mock.callCount(), 0);
});

async function start(t, config, options, stopError) {
  let server;
  const listen = Server.prototype.listen;
  const observed = t.mock.method(Server.prototype, 'listen', function (...args) {
    server = this;
    return Reflect.apply(listen, this, args);
  });
  try {
    const preview = await startRegisteredProviderPreview(config, options);
    t.after(() => stopError ? assert.rejects(preview.stop(), stopError) : preview.stop());
    assert.equal(preview.address.address, '127.0.0.1');
    const send = (socketServer, ...args) => post(preview.address.port, socketServer, config, ...args);
    return { preview, send: send.bind(null, server), sendOnLoopback: send.bind(null, null) };
  } finally {
    observed.mock.restore();
  }
}

test('registered startup is disabled by default and requires real trust inputs', async () => {
  await assert.rejects(startRegisteredProviderPreview(), launchError);
  await assert.rejects(startRegisteredProviderPreview({ enabled: true, port: 0 }), launchError);
});

test('exact active Runner starts on loopback with explicit in-memory fixtures', {
  skip: !fixtureSupported,
}, async t => {
  const { config, options, approve, state, sideEffects, hub } = await fixture(t);
  approve();
  const { preview, send } = await start(t, config, options);
  const target = { runnerId: 'fixture-runner', endpointId: 'fixture-endpoint', profileId: 'fixture-profile' };
  const readProviderObservation = async target => (await preview.readProviderObservations(target))[0] ?? null;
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
  assert.equal(await readProviderObservation(target), null);
  state.time = options.clock();
  const checkedAt = state.time;
  assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'account-verified' });
  const expectedObservation = {
    ...target, provider, version, installation: 'installed', installationObservedAtMs: checkedAt,
    account: 'account-verified', accountObservedAtMs: checkedAt,
  };
  assert.deepEqual(await readProviderObservation(target), expectedObservation);
  assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'account-verified' });
  assert.deepEqual(await readProviderObservation(target), expectedObservation);
  state.sid = 'S-1-5-21-10-20-30-2000';
  assert.equal(await readProviderObservation(target), null);
  assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'setup-denied' });
  state.sid = config.expectedExecution.executionIdentity;
  state.trusted = false;
  assert.equal(await readProviderObservation(target), null);
  assert.equal((await send(setupPath + 'recheck', undefined, cookie)).status, 403);
  state.trusted = true;
  state.grantTrusted = false;
  assert.equal(await readProviderObservation(target), null);
  assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'setup-denied' });
  state.grantTrusted = true;
  assert.deepEqual(await readProviderObservation(target), expectedObservation);
  state.cliUnverified = true;
  assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'setup-denied' });
  assert.equal(await readProviderObservation(target), null);
  state.cliUnverified = false;
  assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'account-verified' });
  assert.deepEqual(await readProviderObservation(target), expectedObservation);
  state.time += PROVIDER_OBSERVATION_MAX_AGE_MS;
  assert.equal(await readProviderObservation(target), null);
  assert.deepEqual((await send(setupPath + 'recheck', undefined, cookie)).body, { state: 'account-verified' });
  assert.equal((await readProviderObservation(target)).account, 'account-verified');
  hub.revoke(config.expectedIdentity.runnerId);
  assert.equal(await readProviderObservation(target), null);
  assert.deepEqual((await send(setupPath + 'plan', undefined, cookie)).body, { state: 'setup-unavailable' });
  assert.equal(sideEffects.probes, 4);
});

test('registered recheck appears in normal localhost HTML and live revocation hides it', {
  skip: !fixtureSupported, timeout: 15_000,
}, async t => {
  const { config, options, approve, state, sideEffects, hub } = await fixture(t);
  approve();
  const { preview, send, sendOnLoopback } = await start(t, config, options);
  const { runnerId, endpointId, profileId } = config.expectedIdentity;
  const management = createServer(undefined, {
    providerStateTargets: [preview.providerStateTarget, { runnerId, endpointId, profileId: 'other-profile' }],
    readProviderObservations: preview.readProviderObservations,
  });
  t.after(() => new Promise(resolve => management.close(resolve)));
  management.listen({ host: '127.0.0.1', port: 0 });
  await once(management, 'listening');
  assert.equal(management.address().address, '127.0.0.1');
  const port = management.address().port;

  let socketServer;
  let sendPreview = sendOnLoopback;
  const requestManagement = (path, options) => httpResponse(port, socketServer, path, options);

  const unknown = ['未確認', '未確認'];
  async function assertManagement(expected, probes, claude = unknown, registrationChecks) {
    const executableReads = sideEffects.executableReads;
    const { bindingReads, registrationReads } = state;
    const { status, headers, text } = await requestManagement('/management');
    assert.equal(status, 200);
    assert.match(headers['content-type'], /^text\/html\b/u);
    assert.equal(headers['cache-control'], 'no-store');
    assert.equal(headers['set-cookie'], undefined);
    const section = text.match(/<section\b[^>]*id="management-providers"[\s\S]*?<\/section>/u)?.[0];
    assert.ok(section);
    const groups = [...section.matchAll(/<h3>(.*?)<\/h3><table>[\s\S]*?<tbody>(.*?)<\/tbody>/gu)];
    const row = (name, [installation, login]) =>
      `<tr><th scope="row">${name}</th><td>${installation}</td><td>${login}</td></tr>`;
    const google = row('Google Antigravity CLI', unknown);
    assert.deepEqual(groups.map(([, heading, rows]) => [heading, rows]), [
      [`端末 ${endpointId} / プロファイル ${profileId} / Runner ${runnerId}`, row('Codex', expected) + google + row('Claude Code', claude)],
      [`端末 ${endpointId} / プロファイル other-profile / Runner ${runnerId}`, row('Codex', unknown) + google + row('Claude Code', unknown)],
    ]);
    assert.equal(state.bindingReads - bindingReads, 1);
    if (registrationChecks !== undefined) assert.equal(state.registrationReads - registrationReads, registrationChecks);
    assert.deepEqual(sideEffects, { probes, executableReads });
    return text;
  }

  try {
    await assertManagement(unknown, 0);
  } catch (error) {
    if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
    // The listeners are real. Hosts that deny local TCP can still exercise
    // both HTTP servers and their authorization with the existing duplex fixture.
    t.diagnostic(`Loopback TCP denied (${error.code}). Using in-memory HTTP sockets.`);
    socketServer = management;
    sendPreview = send;
    await assertManagement(unknown, 0);
  }
  const session = await sendPreview('/api/session', { key: config.key });
  assert.equal(session.status, 200);
  assert.ok(session.cookie);
  const recheck = () => sendPreview(setupPath + 'recheck', undefined, session.cookie);
  assert.deepEqual(await recheck(), { status: 200, body: { state: 'account-verified' }, cookie: undefined });
  const html = await assertManagement(['導入済み', '不要'], 1);
  for (const privateValue of [config.key, session.cookie.split('=')[1], config.expectedIdentity.certificateFingerprint,
    config.expectedExecution.executionIdentity, release.digest, 'Logged in using ChatGPT', '/api/provider-setup/']) {
    assert.equal(html.includes(privateValue), false);
  }
  for (const path of ['/api/session', setupPath + 'recheck']) {
    assert.equal((await requestManagement(path)).status, 404);
    assert.equal((await requestManagement(path, { method: 'POST' })).status, 405);
  }
  const snapshot = await requestManagement('/api/local/runner-management');
  assert.deepEqual(JSON.parse(snapshot.text), { status: 'not-configured' });

  const recheckClaude = () => sendPreview('/api/provider-setup/anthropic/recheck', undefined, session.cookie);
  assert.equal((await recheckClaude()).body.state, 'setup-denied');
  state.approveOtherProvider = true;
  assert.equal((await recheckClaude()).body.state, 'cli-required');
  const missing = ['利用可能な CLI なし', '未確認'];
  await assertManagement(['導入済み', '不要'], 1, missing, 5);

  state.revokedOtherGrant = 'provider-setup';
  await assertManagement(['導入済み', '不要'], 1);
  state.revokedOtherGrant = undefined;
  state.revokedGrant = 'provider-account-consent';
  await assertManagement(['導入済み', '未確認'], 1, missing);
  assert.equal((await recheck()).body.state, 'setup-denied');
  assert.equal(sideEffects.probes, 1);
  state.revokedGrant = 'provider-setup';
  await assertManagement(unknown, 1, missing);
  assert.equal((await recheck()).body.state, 'setup-denied');
  assert.equal(sideEffects.probes, 1);

  state.revokedGrant = undefined;
  let executableVerifications = 0;
  state.afterExecutableVerification = () => {
    if (++executableVerifications === 2) state.bindingProfile = 'replacement-profile';
  };
  assert.equal((await recheck()).body.state, 'setup-denied');
  assert.equal(executableVerifications, 2);
  await assertManagement(unknown, 1);
  state.afterExecutableVerification = undefined;
  state.bindingProfile = undefined;
  await assertManagement(unknown, 1);

  assert.equal((await recheck()).body.state, 'account-verified');
  await assertManagement(['導入済み', '不要'], 2);
  state.beforeProbeResult = () => { state.bindingProfile = 'replacement-profile'; };
  assert.equal((await recheck()).body.state, 'setup-denied');
  await assertManagement(unknown, 3);
  state.beforeProbeResult = undefined;
  state.bindingProfile = undefined;
  assert.equal((await recheck()).body.state, 'account-verified');
  await assertManagement(['導入済み', '不要'], 4);

  state.replacementRegistration = { runner: runnerId, fingerprint: 'AA:'.repeat(31) + 'AA', state: 'active' };
  await assertManagement(unknown, 4);
  assert.equal((await recheck()).body.state, 'setup-denied');
  state.replacementRegistration = undefined;
  assert.equal((await recheck()).body.state, 'account-verified');
  assert.equal((await recheckClaude()).body.state, 'cli-required');
  await assertManagement(['導入済み', '不要'], 5, missing);

  hub.revoke(runnerId);
  await assertManagement(unknown, 5, unknown, 1);
  assert.equal((await recheck()).body.state, 'setup-denied');
  assert.equal(sideEffects.probes, 5);
});

test('installed Hub startup reads bound Antigravity and Claude observations through ordinary Management', {
  skip: !fixtureSupported, timeout: 15_000,
}, async t => {
  const { config, options, approve, state, sideEffects, hub } = await fixture(t, false, true);
  approve();
  const { runnerId, endpointId, profileId, certificateFingerprint } = config.expectedIdentity;
  const target = { runnerId, endpointId, profileId };
  hub.bindWindowsProviderTarget(runnerId, certificateFingerprint, endpointId, profileId);
  const { preview, send } = await start(t, config, options);
  const launch = { schemaVersion: 1, ...target, certificateFingerprint, queuePath: config.dbPath,
    queueId: hub.correctionQueueId(), ownerSid: config.expectedOwnerSid, grantOwnerId: config.grantOwnerId };
  let record = launch;
  let afterObservationRead;
  const key = join(config.protectedDirectory, 'fixture.key');
  const cert = join(config.protectedDirectory, 'fixture.crt');
  const readFileSync = fs.readFileSync;
  const files = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === key) return config.runnerTls.key;
    if (path === cert) return config.runnerTls.cert;
    return readFileSync(path, ...args);
  });
  syncBuiltinESMExports();
  const startup = createInstalledHubStartup(new AbortController().signal);
  t.after(() => startup.stop());
  let server;
  try {
    ({ server } = await startup.start({ port: 0 }, {
      registration: { port: 0, key, cert },
      webOptions: {
        openRegisteredQueue: () => ({ ...hub, close() {} }), // fixture owns the queue
        reviewIntake: { checkReviewBridge() {}, startRegisteredReconciliation() {} },
        providerRegistration: {
          runner: runnerId, fingerprint: certificateFingerprint, protectedDirectory: config.protectedDirectory,
          readSelector: async () => target,
          readLaunchRecord: async () => record,
        },
        async readBoundProviderObservations(...args) {
          const observations = await preview.readBoundProviderObservations(...args);
          afterObservationRead?.(observations);
          return observations;
        },
      },
    }));
  } finally {
    files.mock.restore();
    syncBuiltinESMExports();
  }
  const row = (name, cells) => `<th scope="row">${name}</th>${cells.map(cell => `<td>${cell}</td>`).join('')}`;
  const unknown = ['未確認', '未確認'];
  async function expectRows(google, claude, codex = unknown) {
    const before = { ...sideEffects };
    const { status, text, headers } = await httpResponse(server.address().port, server, '/management');
    assert.equal(status, 200);
    assert.equal(headers['cache-control'], 'no-store');
    assert.ok(text.includes(row('Google Antigravity CLI', google)));
    assert.ok(text.includes(row('Claude Code', claude)));
    assert.ok(text.includes(row('Codex', codex)));
    assert.deepEqual(sideEffects, before);
    for (const privateValue of [certificateFingerprint, config.expectedOwnerSid, config.key, config.dbPath,
      'fixture-private@example.invalid', 'Authentication required', 'Logged in using ChatGPT']) {
      assert.ok(!text.includes(privateValue));
    }
  }

  await expectRows(unknown, unknown);
  const session = await send('/api/session', { key: config.key });
  assert.equal(session.status, 200);
  const recheck = async provider => (await send(`/api/provider-setup/${provider}/recheck`, undefined, session.cookie)).body.state;
  state.time = options.clock();
  assert.equal(await recheck('google-antigravity'), 'auth-required');
  assert.equal(await recheck('anthropic'), 'account-verified');
  assert.equal(await recheck('codex'), 'account-verified');
  const needsLogin = ['導入済み', '必要<br><small>公式 CLI 側の操作が必要</small>'];
  const verified = ['導入済み', '不要'];
  const unknownLogin = ['導入済み', '未確認'];
  await expectRows(needsLogin, verified, verified);

  record = null;
  await expectRows(unknown, unknown);
  for (const mismatch of [{ profileId: 'another-profile' }, { queueId: 'another-queue' },
    { certificateFingerprint: 'AA:'.repeat(31) + 'AA' },
    { queuePath: join(config.protectedDirectory, 'another.sqlite') }, { grantOwnerId: 'another-owner' }]) {
    record = { ...launch, ...mismatch };
    await expectRows(unknown, unknown);
  }
  record = launch;
  state.revokedOtherGrant = 'provider-account-consent';
  await expectRows(unknownLogin, unknownLogin, verified);
  state.revokedOtherGrant = 'provider-setup';
  await expectRows(unknown, unknown, verified);
  state.revokedOtherGrant = undefined;
  state.claudeAuth = 'api_key';
  assert.equal(await recheck('anthropic'), 'account-denied');
  await expectRows(needsLogin, unknownLogin, verified);
  state.time += PROVIDER_OBSERVATION_MAX_AGE_MS;
  await expectRows(unknown, unknown);
  assert.equal(await recheck('anthropic'), 'account-denied');
  afterObservationRead = observations => {
    assert.equal(observations.find(({ provider }) => provider === 'anthropic')?.account, 'auth-rejected');
    hub.revoke(runnerId);
  };
  const revoked = await httpResponse(server.address().port, server, '/management');
  assert.match(revoked.text, /class="management-registration">失効</u);
  assert.doesNotMatch(revoked.text, /導入済み|<td>(必要|不要)<\/td>/u);
  assert.deepEqual(sideEffects.probes, 5);
});

async function checkInstalledObservations(t, providerMode) {
  const { config, options, approve, state, sideEffects, hub } = await fixture(t, false, true);
  approve();
  const { runnerId, endpointId, profileId, certificateFingerprint } = config.expectedIdentity;
  const target = { runnerId, endpointId, profileId };
  hub.bindWindowsProviderTarget(runnerId, certificateFingerprint, endpointId, profileId);
  const launch = { schemaVersion: 1, ...target, certificateFingerprint, queuePath: config.dbPath,
    queueId: hub.correctionQueueId(), ownerSid: config.expectedOwnerSid, grantOwnerId: config.grantOwnerId };
  let record = launch;
  const grantDeadline = Date.now() + 600_000;
  let accountRevoked = false;
  const { key: clientKey, cert: clientCert } = config.runnerTls;
  const tls = certificate();
  const key = join(config.protectedDirectory, 'fixture.key');
  const cert = join(config.protectedDirectory, 'fixture.crt');
  const readFileSync = fs.readFileSync;
  const files = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === key) return tls.key;
    if (path === cert) return tls.cert;
    return readFileSync(path, ...args);
  });
  syncBuiltinESMExports();
  const webOptions = {
    openRegisteredQueue: () => ({ ...hub, close() {} }),
    providerRegistration: {
      runner: runnerId, fingerprint: certificateFingerprint, readSelector: async () => target,
      readLaunchRecord: async () => record,
      async readObservationGrants() { return { setup: grantDeadline, account: accountRevoked ? undefined : grantDeadline }; },
    },
  };
  const dataPath = join(config.applicationRoot, 'tasks.json');
  const startup = createInstalledHubStartup(new AbortController().signal, {
    loadProviderOptions: async () => ({
      dataPath, webOptions: { ...webOptions, providerOnly: true, verifyCodexOwner: () => false },
    }),
    validateProviderData: path => assert.equal(path, dataPath),
  });
  t.after(() => startup.stop());
  let server;
  let bridge;
  const saved = process.env;
  try {
    const settings = {
      registration: { port: 0, key, cert },
      webOptions: {
        ...webOptions,
        reviewIntake: { checkReviewBridge() {}, startRegisteredReconciliation() {} },
      },
    };
    if (providerMode) {
      process.env = {
        ...saved, HUB_REVIEW_REGISTERED_PORT: '0', HUB_REVIEW_REGISTERED_TLS_KEY: key,
        HUB_REVIEW_REGISTERED_TLS_CERT: cert,
      };
    }
    ({ server, bridge } = await startup.start({ port: 0, providerMode }, providerMode ? undefined : settings));
  } finally {
    process.env = saved;
    files.mock.restore();
    syncBuiltinESMExports();
  }
  bridge.server.prependListener('secureConnection', socket => {
    Object.defineProperties(socket, { localAddress: { value: '127.0.0.1' }, remoteAddress: { value: '127.0.0.1' } });
  });
  const producer = { ...config, runnerTls: { ...config.runnerTls, ca: tls.cert } };
  options.runnerAgent.createConnection = settings => tlsConnect({ ...settings, socket: memoryConnection(bridge.server) });
  const send = (body, credentials = { key: clientKey, cert: clientCert }) => runnerRequest(
    { url: producer.runnerTls.url, ca: tls.cert, ...credentials }, 'provider-observation', body, options.runnerAgent);
  const get = () => httpResponse(server.address().port, server, '/management');
  async function expectRows(google, claude) {
    const before = { ...sideEffects };
    const { status, text, headers } = await get();
    assert.equal(status, 200);
    assert.equal(headers['cache-control'], 'no-store');
    for (const [name, cells] of [['Google Antigravity CLI', google], ['Claude Code', claude]]) {
      assert.ok(text.includes(`<th scope="row">${name}</th>${cells.map(cell => `<td>${cell}</td>`).join('')}`));
    }
    for (const privateValue of [certificateFingerprint, config.expectedOwnerSid, config.dbPath, clientKey,
      'fixture-private@example.invalid', 'Authentication required']) assert.ok(!text.includes(privateValue));
    assert.deepEqual(sideEffects, before);
  }

  const unknown = ['未確認', '未確認'];
  const google = PROVIDER_RELEASE_CATALOG.find(item => item.provider === 'google-antigravity');
  const begin = { phase: 'begin', ...target, provider: google.provider, version: google.version, digest: google.digest };
  await expectRows(unknown, unknown);
  await assert.rejects(send(begin, {}), { status: 401 });
  await assert.rejects(send(begin, certificate()), { status: 403 });
  await assert.rejects(send({ ...begin, profileId: 'other-profile' }), { status: 403 });
  record = { ...launch, queueId: 'another-queue' };
  await assert.rejects(send(begin), { status: 403 });
  if (providerMode) {
    await assert.rejects(observeRegisteredProvider(producer, google.provider, options), launchError);
    assert.equal(sideEffects.probes, 0);
  }
  record = launch;
  if (providerMode) {
    await assert.rejects(runnerRequest(producer.runnerTls, 'status', {}, options.runnerAgent), { status: 404 });
    for (const [method, path] of [
      ['PUT', '/api/tasks'], ['POST', '/api/execution'],
      ['POST', '/api/local/schedules'], ['PATCH', '/api/local/schedules'],
      ['POST', '/local-review/api/intake-operator'],
    ]) {
      const response = await httpResponse(server.address().port, server, path, {
        method, headers: { 'Content-Type': 'application/json' }, payload: '{}',
      });
      assert.equal(response.status, 404, `${method} ${path}`);
    }
  }
  const pending = await send(begin);
  const finish = { phase: 'finish', provider: google.provider, ...pending, installation: 'installed', account: 'auth-required' };
  await assert.rejects(send({ ...finish, rawOutput: 'private' }), { status: 400 });
  accountRevoked = true;
  await assert.rejects(send(finish), { status: 403 });
  accountRevoked = false;
  await assert.rejects(send(finish), { status: 403 });
  await expectRows(unknown, unknown);

  const scopedProducer = {
    ...producer,
    verifyLaunchBoundary: undefined,
    verifyOwnerDirectory: undefined,
    lookupProtectedGrant: options.grantLookup({ verifyOwnerDirectory: () => state.grantTrusted }),
    readObservationAuthority: async () => state.trusted,
    async verifyProbeExecutable(path) {
      assert.equal(path, join(config.protectedDirectory, 'agy.exe'));
      state.afterProbeVerification?.();
      return !state.binaryAclDenied;
    },
  };
  state.trusted = false;
  await assert.rejects(observeRegisteredProvider(scopedProducer, google.provider, options), launchError);
  state.trusted = true;
  for (const operation of ['provider-setup', 'provider-account-consent']) {
    state.revokedOtherGrant = operation;
    assert.deepEqual(await observeRegisteredProvider(scopedProducer, google.provider, options), { recorded: false });
  }
  state.revokedOtherGrant = undefined;
  state.cliUnverified = true;
  assert.deepEqual(await observeRegisteredProvider(scopedProducer, google.provider, options), { recorded: false });
  state.cliUnverified = false;
  state.binaryAclDenied = true;
  assert.deepEqual(await observeRegisteredProvider(scopedProducer, google.provider, options), { recorded: false });
  state.binaryAclDenied = false;
  state.afterProbeVerification = () => { state.revokedOtherGrant = 'provider-account-consent'; };
  assert.deepEqual(await observeRegisteredProvider(scopedProducer, google.provider, options), { recorded: false });
  state.afterProbeVerification = state.revokedOtherGrant = undefined;
  assert.equal(sideEffects.probes, 0);
  await expectRows(unknown, unknown);

  const noPreview = t.mock.method(Server.prototype, 'listen', () => assert.fail('Unexpected listener'));
  try {
    assert.deepEqual(await observeRegisteredProvider(scopedProducer, google.provider, options), { recorded: true });
    assert.deepEqual(await observeRegisteredProvider(producer, 'anthropic', options), { recorded: true });
  } finally {
    noPreview.mock.restore();
  }
  assert.equal(sideEffects.probes, 2);
  await expectRows(['導入済み', '必要<br><small>公式 CLI 側の操作が必要</small>'], ['導入済み', '不要']);
  accountRevoked = true;
  await expectRows(['導入済み', '未確認'], ['導入済み', '未確認']);
  accountRevoked = false;
  await expectRows(['導入済み', '未確認'], ['導入済み', '未確認']);
  const advanced = Date.now() + PROVIDER_OBSERVATION_MAX_AGE_MS;
  const time = t.mock.method(Date, 'now', () => advanced);
  try { await expectRows(unknown, unknown); } finally { time.mock.restore(); }
  assert.deepEqual(await observeRegisteredProvider(producer, 'anthropic', options), { recorded: true });
  hub.revoke(runnerId);
  await assert.rejects(send(begin), { status: 403 });
  const revoked = await get();
  assert.match(revoked.text, /class="management-registration">失効</u);
  assert.doesNotMatch(revoked.text, /導入済み|<td>(必要|不要)<\/td>/u);
  assert.equal(sideEffects.probes, 3);
}

test('installed review startup receives explicit headless provider observations over enrolled mTLS', {
  skip: !fixtureSupported, timeout: 15_000,
}, t => checkInstalledObservations(t, false));

test('stock provider-only startup shows fresh one-shot observations in Management', {
  skip: !fixtureSupported, timeout: 15_000,
}, t => checkInstalledObservations(t, true));

test('registered preview smoke-checks real disk readers', {
  skip: !fixtureSupported || !root, timeout: 90_000,
}, async t => {
  const { config, options, approve, sideEffects, hub } = await fixture(t, true);
  approve();
  const { preview, send } = await start(t, config, options);
  const { runnerId, endpointId, profileId } = config.expectedIdentity;
  const target = { runnerId, endpointId, profileId };
  const session = await send('/api/session', { key: config.key });
  assert.equal(session.status, 200);
  assert.deepEqual((await send(setupPath + 'recheck', undefined, session.cookie)).body, { state: 'account-verified' });
  const [{ installation, account }] = await preview.readProviderObservations(target);
  assert.deepEqual({ installation, account }, { installation: 'installed', account: 'account-verified' });
  hub.revoke(runnerId);
  assert.deepEqual(await preview.readProviderObservations(target), []);
  assert.equal(sideEffects.probes, 1);
});

test('pending, mismatched, and untrusted fixtures never bind the preview or inspect a CLI', {
  skip: !fixtureSupported,
}, async t => {
  const { config, options, approve, state, sideEffects, validTo } = await fixture(t);
  const listen = t.mock.method(Server.prototype, 'listen', () => { throw new Error('Unexpected listener'); });
  const reject = overrides => assert.rejects(startRegisteredProviderPreview({ ...config, ...overrides }, options), launchError);
  await reject({});
  approve();
  await reject({ applicationRoot: undefined });
  await reject({ expectedOwnerSid: 'S-1-5-21-10-20-30-2000' });
  state.bindingUnavailable = true;
  await reject({});
  state.bindingUnavailable = false;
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
  state.sid = 'S-1-5-21-10-20-30-2000';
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

test('registered preview stop waits for the native status probe to close', {
  skip: !fixtureSupported, timeout: 8000,
}, async t => {
  const { config, options, approve, state } = await fixture(t);
  approve();
  const { preview, send } = await start(t, config, options);
  const { cookie } = await send('/api/session', { key: config.key });
  state.holdProbe = Promise.withResolvers();
  state.killedProbe = Promise.withResolvers();
  const recheck = send(setupPath + 'recheck', undefined, cookie).catch(error => error);
  const child = await state.holdProbe.promise;
  const stopping = preview.stop();
  assert.equal(preview.stop(), stopping);
  let settled = false;
  void stopping.then(() => { settled = true; }, () => { settled = true; });
  assert.equal(await state.killedProbe.promise, 'SIGKILL');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  child.emit('close', null, 'SIGKILL');
  await stopping;
  const result = await recheck;
  assert.notEqual(result.body?.state, 'account-verified');
  const { runnerId, endpointId, profileId } = config.expectedIdentity;
  assert.deepEqual(await preview.readProviderObservations({ runnerId, endpointId, profileId }), []);
});

for (const phase of ['before', 'during']) {
  test(`registered preview stop reports unconfirmed probe cleanup ${phase} shutdown`, {
    skip: !fixtureSupported, timeout: 8000,
  }, async t => {
    const { config, options, approve, state } = await fixture(t);
    approve();
    const { preview, send } = await start(t, config, options, NativeProbeCleanupError);
    const { cookie } = await send('/api/session', { key: config.key });
    state.holdProbe = Promise.withResolvers();
    state.killedProbe = Promise.withResolvers();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const recheck = send(setupPath + 'recheck', undefined, cookie).catch(error => error);
    await state.holdProbe.promise;
    if (phase === 'before') t.mock.timers.tick(10_000);
    const stopping = phase === 'during' ? assert.rejects(preview.stop(), NativeProbeCleanupError) : undefined;
    assert.equal(await state.killedProbe.promise, 'SIGKILL');
    t.mock.timers.tick(2_000);
    const result = await recheck;
    if (phase === 'before') assert.deepEqual(result.body, { state: 'account-unknown' });
    await (stopping ?? assert.rejects(preview.stop(), NativeProbeCleanupError));
  });
}
