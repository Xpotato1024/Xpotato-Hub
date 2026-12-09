import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Agent as HttpAgent, createServer as createHttpServer, request as httpRequest } from 'node:http';
import { Agent } from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, resolve, win32 } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { connect as tlsConnect } from 'node:tls';
import { runInNewContext } from 'node:vm';
import { createServer, loadInstalledProviderOptions, loadLocalReviewOptions } from '../apps/local-hub/server.mjs';
import { readProviderLaunchRecord, writeProviderLaunchRecord } from '../apps/local-hub/provider-launch-record.mjs';
import { createView } from '../apps/local-hub/tailnet-view.mjs';
import { createRegisteredReviewListener } from '../apps/local-hub/registered-review-listener.mjs';
import { createInstalledHubStartup } from '../apps/local-hub/registered-review-lifecycle.mjs';
import { openHub } from '../apps/local-runner/storage.mjs';
import { runnerRequest } from '../apps/local-runner/transport.mjs';
import { normalizeWindowsFileAccessMask } from '../apps/local-runner/windows-file-access-mask.mjs';
import { CORRECTION_PROFILE } from '../apps/local-runner/git-contract.mjs';
import { createCodexLoginPoll, prepareCodexLogin } from '../apps/local-runner/provider-codex-login.mjs';
import { codexLoginAction } from '../apps/local-runner/provider-codex-login-contract.mjs';
import { PROVIDER_RELEASE_CATALOG } from '../apps/local-runner/provider-release-catalog.mjs';
import { hubAssets } from '../scripts/distribution/build.mjs';
import { certificate, fixtureEnvironment } from '../scripts/distribution/runner/runner-fixture.mjs';

const header = 'X-Hub-Provider-Startup';
const missing = 'owner-binding=unverified; provider-grants=unverified; observations=unavailable';
const localAppData = 'C:\\Users\\Fixture\\AppData\\Local';
const applicationRoot = win32.join(localAppData, 'Xpotato', 'hub');
const sid = 'S-1-5-21-10-20-30-1000';
const system = 'S-1-5-18';
const selector = { schemaVersion: 1, runnerId: 'fixture-runner', endpointId: 'fixture-device', profileId: 'fixture-profile' };
const providerStatus = 'provider-registration-status';
const fixtureQueuePath = win32.join(localAppData, 'Xpotato', 'data', 'runner.sqlite');
const fixtureQueueId = '10000000-0000-4000-8000-000000000001';

test('Normal installed startup consumes the verified queue and TLS handoff', { timeout: 15000 }, async t => {
  const openssl = findOpenSsl();
  if (!openssl) return t.skip('OpenSSL is required for synthetic TLS');
  const fixturePath = fs.mkdtempSync(resolve(tmpdir(), 'hub-enrollment-'));
  let queue;
  t.after(() => {
    try {
      queue?.close();
    } finally {
      fs.rmSync(fixturePath, { recursive: true, force: true });
    }
  });
  const tlsEnv = { ...fixtureEnvironment(fixturePath), RANDFILE: '' };
  const tls = certificate(openssl, tlsEnv);
  const runner = certificate(openssl, tlsEnv);
  const { fingerprint256 } = new X509Certificate(runner.cert);
  const queuePath = resolve(fs.realpathSync.native(fixturePath), 'runner.sqlite');
  queue = openHub(queuePath);
  const queueId = queue.correctionQueueId();
  const reserved = createHttpServer();
  await once(reserved.listen(0, '127.0.0.1'), 'listening');
  const port = reserved.address().port;
  await new Promise(resolve => reserved.close(resolve));
  const launch = { dataPath: 'fixture.json', executable: 'fixture-hub', port: 0, deviceProfilesPath: 'profiles.json' };
  const readProviderObservations = () => assert.fail('HEAD must not call the observation reader');
  const webOptions = { readProviderObservations, providerStartupDiagnostic: missing };
  const handoff = { port, queuePath, queueId, tls };
  const enrollmentHeader = 'X-Hub-Runner-Enrollment';
  const startup = createInstalledHubStartup(new AbortController().signal, {
    loadReviewOptions(options) {
      assert.deepEqual(options, { requireRegistered: false,
        installedLaunch: { executable: launch.executable, dataPath: launch.dataPath } });
      return webOptions;
    },
    readVerifiedEnrollment(installation) {
      assert.deepEqual(installation, { dataPath: launch.dataPath, executable: launch.executable });
      return handoff;
    },
    createWebServer(dataPath, options) {
      assert.equal(dataPath, launch.dataPath);
      assert.equal(options.deviceProfilesPath, launch.deviceProfilesPath);
      assert.equal(options.runnerSnapshotPath, process.env.HUB_RUNNER_PILOT_SNAPSHOT);
      assert.equal(options.runnerScheduleDbPath, process.env.HUB_RUNNER_SCHEDULE_DB);
      assert.equal(options.readProviderObservations, readProviderObservations);
      return createServer(dataPath, options);
    },
  });
  const agent = new Agent({ maxCachedSessions: 0 });
  let started;
  try {
    started = await startup.start(launch);
    assert.deepEqual(started.enrollmentServer.address(), { address: '127.0.0.1', family: 'IPv4', port });
    assert.equal(started.server.address().address, '127.0.0.1');
    const { headers } = await request(started.server);
    assert.equal(headers[enrollmentHeader], 'listening');
    assert.equal(headers[header], missing);
    const endpoint = { ...runner, ca: tls.cert, url: `https://127.0.0.1:${port}` };
    const send = (action, body) => runnerRequest(endpoint, action, body, agent);
    const { token } = queue.invite(selector.runnerId);
    assert.equal((await send('join', { token })).state, 'pending');
    queue.approve(selector.runnerId, fingerprint256);
    assert.equal((await send('status')).state, 'active');
    await assert.rejects(send('claim', { correctionProfile: CORRECTION_PROFILE }), { status: 404 });
    queue.revoke(selector.runnerId);
    await assert.rejects(send('status'), { status: 403 });
  } finally {
    agent.destroy();
    await startup.stop();
    await started?.lifetime;
  }
  assert.equal(started.enrollmentServer.address(), null);
  assert.equal(started.server.address(), null);
  assert.equal((await request(started.server)).headers[enrollmentHeader], 'unavailable');

  const otherQueuePath = resolve(fs.realpathSync.native(fixturePath), 'other.sqlite');
  openHub(otherQueuePath).close();
  for (const [name, readVerifiedEnrollment, webPort, status] of [
    ['no adapter', undefined, 0, undefined],
    ['verification failed', () => { throw new Error('fixture credential'); }, 0, 'unavailable'],
    ['wrong queue', () => ({ ...handoff, queuePath: otherQueuePath }), 0, 'unavailable'],
    ['invalid port', () => ({ ...handoff, port: 1023 }), 0, 'unavailable'],
    ['missing TLS', () => ({ ...handoff, tls: { key: [], cert: [] } }), 0, 'unavailable'],
    ['Web port collision', () => handoff, port, 'unavailable'],
  ]) {
    await t.test(name, async () => {
      const fallback = createInstalledHubStartup(new AbortController().signal, {
        loadReviewOptions: () => webOptions,
        readVerifiedEnrollment,
      });
      let running;
      try {
        running = await fallback.start({ ...launch, port: webPort });
        assert.equal(running.enrollmentServer, undefined);
        assert.ok(running.server.listening);
        const { headers } = await request(running.server);
        assert.equal(headers[enrollmentHeader], status);
        assert.equal(headers[header], missing);
      } finally {
        await fallback.stop();
        await running?.lifetime;
      }
    });
  }
});

test('Installed Hub manages the verified enrollment listener and falls back to Web', async t => {
  for (const scenario of ['unset', 'running', 'failed open', 'failed creation', 'failed enrollment bind',
    'failed Web bind', 'aborted enrollment bind']) {
    await t.test(scenario, async () => {
      const controller = new AbortController();
      const events = [];
      const failure = new Error('fixture startup failed');
      const makeServer = (name, fail) => Object.assign(new EventEmitter(), {
        listening: false,
        listen(options) {
          assert.deepEqual(options, { host: '127.0.0.1', port: name === 'Web' ? 4317 : 4319 });
          events.push('listen ' + name);
          setImmediate(() => {
            if (fail) return this.emit('error', failure);
            if (name === 'enrollment' && scenario === 'aborted enrollment bind') controller.abort();
            this.listening = true;
            this.emit('listening');
          });
          return this;
        },
        close(done) {
          this.listening = false;
          setImmediate(() => {
            events.push('closed ' + name);
            this.emit('close');
            done();
          });
        },
      });
      const enrollmentServer = makeServer('enrollment', scenario === 'failed enrollment bind');
      const webServer = makeServer('Web', scenario === 'failed Web bind');
      const startup = createInstalledHubStartup(controller.signal, {
        loadReviewOptions: () => assert.fail('environment review settings'),
        loadProviderOptions: () => assert.fail('installed provider settings'),
        createListener: () => assert.fail('legacy review listener'),
        createDiagnosticListener: () => assert.fail('diagnostic listener'),
        createWebServer: () => webServer,
      });
      const launch = { dataPath: 'fixture.json', executable: 'fixture.exe', port: 4317 };
      const settings = { registration: null, webOptions: {} };
      const enrollment = {
        port: 4319,
        open() {
          events.push('open queue');
          if (scenario === 'failed open') throw failure;
          return {
            createListener(options) {
              listenerOptions.push(options);
              events.push('create enrollment');
              if (scenario === 'failed creation') throw failure;
              return enrollmentServer;
            },
            close() { events.push('closed queue'); },
          };
        },
      };
      const listenerOptions = [];
      const start = startup.start(launch, scenario === 'unset' ? settings : { ...settings, enrollment });
      try {
        if (scenario === 'failed Web bind') {
          await assert.rejects(start, error => error === failure);
        } else if (scenario === 'aborted enrollment bind') {
          assert.equal(await start, undefined);
        } else {
          const started = await start;
          assert.equal(started.server, webServer);
          assert.equal(webServer.listening, true);
          assert.equal(started.enrollmentServer, scenario === 'running' ? enrollmentServer : undefined);
          assert.equal(enrollmentServer.listening, scenario === 'running');
          await startup.stop();
          await started.lifetime;
        }
      } finally {
        await startup.stop();
      }
      assert.deepEqual(listenerOptions, ['unset', 'failed open'].includes(scenario)
        ? [] : [{ enrollmentOnly: true }]);
      assert.deepEqual(events, {
        unset: ['listen Web', 'closed Web'],
        running: ['open queue', 'create enrollment', 'listen enrollment', 'listen Web',
          'closed enrollment', 'closed Web', 'closed queue'],
        'failed open': ['open queue', 'listen Web', 'closed Web'],
        'failed creation': ['open queue', 'create enrollment', 'closed queue', 'listen Web', 'closed Web'],
        'failed enrollment bind': ['open queue', 'create enrollment', 'listen enrollment',
          'closed queue', 'listen Web', 'closed Web'],
        'failed Web bind': ['open queue', 'create enrollment', 'listen enrollment', 'listen Web',
          'closed enrollment', 'closed queue'],
        'aborted enrollment bind': ['open queue', 'create enrollment', 'listen enrollment', 'closed enrollment',
          'closed queue'],
      }[scenario]);
    });
  }
});

test('Installed Hub rejects enrollment alongside explicit legacy configuration', async () => {
  const startup = createInstalledHubStartup(new AbortController().signal, {
    loadReviewOptions: () => assert.fail('environment review settings'),
    loadProviderOptions: () => assert.fail('installed provider settings'),
    createListener: () => assert.fail('legacy review listener'),
    createDiagnosticListener: () => assert.fail('diagnostic listener'),
    createWebServer: () => assert.fail('Web server'),
  });
  const launch = { dataPath: 'fixture.json', executable: 'fixture.exe', port: 4317 };
  const settings = {
    registration: null,
    webOptions: {},
    enrollment: { port: 4319, open: () => assert.fail('enrollment queue') },
  };
  const rejection = /configure the installed Runner enrollment listener/;
  await assert.rejects(startup.start({ ...launch, providerMode: true }, settings), rejection);
  await assert.rejects(startup.start(launch, { ...settings, registration: { port: 4320 } }), rejection);
  await assert.rejects(startup.start(launch, { ...settings, diagnostic: {} }), rejection);
  await assert.rejects(startup.start(launch, {
    ...settings, webOptions: { openRegisteredQueue: () => assert.fail('legacy queue') },
  }), rejection);
  const name = 'HUB_REVIEW_REGISTERED_PORT';
  const previous = process.env[name];
  try {
    process.env[name] = '4320';
    await assert.rejects(startup.start(launch, settings), rejection);
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
    await startup.stop();
  }
});

test('Installed Hub honors explicit Web and registration settings without legacy loaders', async t => {
  const launch = { dataPath: 'fixture.json', executable: 'fixture.exe', port: 0 };
  const trustedRegistration = { port: 0, key: 'fixture-key', cert: 'fixture-cert' };
  const cases = [
    ['Web only', { registration: null, webOptions: { providerStartupDiagnostic: missing } }],
    ['trusted registration', { registration: trustedRegistration, webOptions: {} }],
  ];

  for (const [name, settings] of cases) {
    await t.test(name, async () => {
      const webServer = createHttpServer();
      const bridge = {
        server: createHttpServer(),
        port: 0,
        readRegisteredProviderTarget: () => undefined,
        startReconciliation: () => () => {},
        closeQueue() {},
        startCodexLogin: () => assert.fail('provider Codex login'),
      };
      const listenerCalls = [];
      const webCalls = [];
      const expectedBridge = settings.registration === null ? undefined : bridge;
      const startup = createInstalledHubStartup(new AbortController().signal, {
        loadReviewOptions: () => assert.fail('environment review settings'),
        loadProviderOptions: () => assert.fail('installed provider settings'),
        createListener(...args) {
          listenerCalls.push(args);
          return bridge;
        },
        createWebServer(...args) {
          webCalls.push(args);
          return webServer;
        },
      });

      try {
        const started = await startup.start(launch, settings);
        assert.equal(started.server, webServer);
        assert.equal(started.bridge, expectedBridge);
        assert.deepEqual(listenerCalls, expectedBridge
          ? [[launch.dataPath, settings.webOptions, trustedRegistration]] : []);
        assert.deepEqual(webCalls, [[launch.dataPath, {
          ...settings.webOptions,
          readRegisteredProviderTarget: expectedBridge?.readRegisteredProviderTarget,
          codexLogin: undefined,
        }]]);
        assert.equal(webServer.address()?.address, '127.0.0.1');
        assert.equal(bridge.server.address()?.address, expectedBridge ? '127.0.0.1' : undefined);
      } finally {
        await startup.stop();
      }
    });
  }
});

test('Hub SEA includes the installed Hub startup and its registered listener', () => {
  const require = createRequire(import.meta.url);
  for (const [name, exported] of [
    ['registered-review-lifecycle', 'createInstalledHubStartup'],
    ['registered-review-listener', 'createRegisteredReviewListener'],
  ]) {
    const asset = 'apps/local-hub/' + name + '.mjs';
    assert.equal(hubAssets.filter(path => path === asset).length, 1, asset);
    assert.equal(typeof require('../' + asset)[exported], 'function', asset);
  }
});

test('Installed Hub closes both servers before releasing the queue when reconciliation shutdown fails', async t => {
  for (const scenario of ['synchronous throw', 'asynchronous rejection']) {
    await t.test(scenario, async () => {
      const failure = new Error('fixture reconciliation shutdown failed');
      const events = [];
      const makeServer = name => Object.assign(new EventEmitter(), {
        listen() {
          this.listening = true;
          queueMicrotask(() => this.emit('listening'));
          return this;
        },
        close(done) {
          events.push('close ' + name);
          this.listening = false;
          setImmediate(() => {
            events.push('closed ' + name);
            this.emit('close');
            done();
          });
        },
      });
      const startup = createInstalledHubStartup(new AbortController().signal, {
        createListener: () => ({
          server: makeServer('bridge'),
          port: 4319,
          startReconciliation() {
            return () => {
              if (scenario === 'synchronous throw') throw failure;
              return Promise.reject(failure);
            };
          },
          closeQueue() { events.push('close queue'); },
        }),
        createWebServer: () => makeServer('Web'),
      });
      await startup.start({ dataPath: 'fixture.json', executable: 'fixture.exe', port: 4317 },
        { registration: { port: 4319, key: 'fixture-key', cert: 'fixture-cert' }, webOptions: {} });
      await assert.rejects(startup.stop(), error => error === failure);
      assert.deepEqual(events, ['close bridge', 'close Web', 'closed bridge', 'closed Web', 'close queue']);
    });
  }
});

test('Installed Hub binds the diagnostic and Web listeners on loopback and releases the queue last', async t => {
  for (const scenario of ['running', 'failed diagnostic bind', 'failed Web bind', 'aborted bind']) {
    await t.test(scenario, async () => {
      const controller = new AbortController();
      const events = [];
      const failure = new Error('fixture bind failed');
      const makeServer = (name, fail) => Object.assign(new EventEmitter(), {
        listening: false,
        listen(options) {
          events.push(['listen', name, options]);
          setImmediate(() => {
            if (fail) return this.emit('error', failure);
            if (name === 'diagnostic' && scenario === 'aborted bind') controller.abort();
            this.listening = true;
            this.emit('listening');
          });
          return this;
        },
        close(done) {
          setImmediate(() => {
            this.listening = false;
            events.push('closed ' + name);
            this.emit('close');
            done();
          });
        },
      });
      const diagnosticServer = makeServer('diagnostic', scenario === 'failed diagnostic bind');
      const webServer = makeServer('Web', scenario === 'failed Web bind');
      const queue = { close() { events.push('closed queue'); } };
      const tls = { key: 'fixture-key', cert: 'fixture-cert' };
      const pinnedTarget = { ...selector, certificateFingerprint: 'a'.repeat(64) };
      const startup = createInstalledHubStartup(controller.signal, {
        createListener: () => assert.fail('registered review listener'),
        loadProviderOptions: () => assert.fail('installed provider settings'),
        loadReviewOptions: () => assert.fail('environment review settings'),
        createDiagnosticListener(...args) {
          assert.deepEqual(args, [queue, tls, pinnedTarget]);
          return diagnosticServer;
        },
        createWebServer(_dataPath, options) {
          assert.deepEqual(options, { readRegisteredProviderTarget: undefined, codexLogin: undefined });
          return webServer;
        },
      });
      const launch = { dataPath: 'fixture.json', executable: 'fixture.exe', port: 4317 };
      const settings = { registration: null, webOptions: {}, diagnostic: {
        port: 0, tls, pinnedTarget, openQueue: () => queue,
      } };
      try {
        await assert.rejects(startup.start({ ...launch, providerMode: true }, settings), /diagnostic listener/);
        await assert.rejects(startup.start(launch, {
          ...settings, registration: { port: 4319, key: tls.key, cert: tls.cert },
        }), /diagnostic listener/);
        await assert.rejects(startup.start(launch, {
          ...settings, diagnostic: { ...settings.diagnostic, port: 1023 },
        }), /diagnostic listener/);
        assert.deepEqual(events, []);

        const started = startup.start(launch, settings);
        if (scenario.startsWith('failed')) {
          await assert.rejects(started, error => error === failure);
        } else if (scenario === 'aborted bind') {
          assert.equal(await started, undefined);
        } else {
          const { server, bridge, diagnosticServer: boundDiagnostic, lifetime } = await started;
          assert.equal(server, webServer);
          assert.equal(bridge, undefined);
          assert.equal(boundDiagnostic, diagnosticServer);
          assert.equal(diagnosticServer.listening && webServer.listening, true);
          assert.equal(diagnosticServer.listenerCount('close'), 1);
          assert.equal(webServer.listenerCount('close'), 1);
          await startup.stop();
          await lifetime;
        }
      } finally {
        await startup.stop();
      }
      assert.deepEqual(events, [
        ['listen', 'diagnostic', { host: '127.0.0.1', port: 0 }],
        ...(scenario === 'running' || scenario === 'failed Web bind'
          ? [['listen', 'Web', { host: '127.0.0.1', port: 4317 }]] : []),
        ...(scenario === 'failed diagnostic bind' ? [] : ['closed diagnostic']),
        ...(scenario === 'running' ? ['closed Web'] : []),
        'closed queue',
      ]);
    });
  }
});

function launchRecord(fingerprint, queueId = fixtureQueueId) {
  return { ...selector, ownerSid: sid, certificateFingerprint: fingerprint,
    queuePath: fixtureQueuePath, queueId, grantOwnerId: 'fixture-owner' };
}

function connectStreams(server, properties = {}) {
  const side = () => new Duplex({
    read() {},
    write(chunk, _encoding, callback) { this.peer.push(chunk); callback(); },
    final(callback) { this.peer.push(null); callback(); },
    destroy(error, callback) { this.peer?.push(null); callback(error); },
  });
  const client = side();
  const peer = Object.assign(side(), properties);
  client.peer = peer;
  peer.peer = client;
  server.emit('connection', peer);
  return client;
}

function selectorSnapshot(paths, binding, scenario) {
  return Buffer.from(JSON.stringify({ fixedLocalVolume: true, entries: paths.map((path, index) => {
    const isLeaf = index === paths.length - 1;
    const owned = index >= paths.length - 2;
    let ownerSid = owned && scenario !== 'wrong SID' ? sid : system;
    const aces = [{ type: 'allow', sid: ownerSid, mask: 0x001f01ff, flags: 0 }];
    // Reproduce the access masks and inheritance scope observed on the hosted drive root.
    if (index === 0 && scenario === 'untrusted volume owner') ownerSid = 'S-1-5-21-10-20-30-1001';
    if (index === 0 && scenario === 'untrusted volume add-subdirectory') {
      aces.push({ type: 'allow', sid: 'S-1-5-32-545', mask: 0x04, flags: 0 });
    }
    if (index === 0 && scenario === 'untrusted volume inheritable write') {
      aces.push({ type: 'allow', sid: 'S-1-5-32-545', mask: normalizeWindowsFileAccessMask(0xe0010000), flags: 0x0b });
    }
    return { path, kind: isLeaf ? 'file' : 'directory', ownerSid, reparsePoint: false,
      daclProtected: owned && scenario !== 'unprotected binding', daclCanonical: true,
      aces,
      ...(isLeaf && { payload: Buffer.from(JSON.stringify(binding)).toString('base64') }) };
  }) }));
}

async function request(server, overrides) {
  const headers = {};
  let status;
  let body;
  await server.listeners('request')[0]({
    method: 'HEAD', url: '/management', headers: { host: '127.0.0.1:4317' },
    socket: { localPort: 4317, remoteAddress: '127.0.0.1' }, ...overrides,
  }, {
    setHeader(name, value) { headers[name] = value; },
    writeHead(code, values) { status = code; Object.assign(headers, values); },
    end(content) { body = content; },
  });
  return { status, headers, body };
}

test('normal Hub exposes the same redacted startup check on local HEAD and GET', async t => {
  const env = process.env;
  process.env = {};
  t.after(() => { process.env = env; });
  const server = createServer(undefined, await loadLocalReviewOptions());
  for (const method of ['HEAD', 'GET']) {
    const result = await request(server, { method });
    assert.equal(result.status, 200);
    assert.equal(result.headers[header], `v1; runner-review=not-configured; ${missing}`);
    assert.equal(result.headers['Cache-Control'], 'no-store');
    if (method === 'HEAD') assert.equal(result.body, '');
    else assert.doesNotMatch(result.body, /導入済み/);
  }
  for (const [overrides, status] of [
    [{ headers: { host: '127.0.0.1:4317', origin: 'https://fixture.invalid' } }, 403],
    [{ socket: { localPort: 4317, remoteAddress: '100.64.0.5' } }, 403],
    [{ method: 'POST' }, 405],
    [{ url: '/management?runner=fixture' }, 404],
    [{ url: '/management.mjs' }, 200],
  ]) {
    const result = await request(server, overrides);
    assert.equal(result.status, status);
    assert.equal(result.headers[header], undefined);
  }
  const view = createView({ listenIP: '100.64.0.4', listenPort: 4318, backendPort: 4317 });
  const tailnet = await request(view, {
    headers: { host: '100.64.0.4:4318' }, rawHeaders: ['Host', '100.64.0.4:4318'],
    socket: { localAddress: '100.64.0.4', remoteAddress: '100.64.0.5' },
  });
  assert.equal(tailnet.status, 404);
  assert.equal(tailnet.headers[header], undefined);
  assert.equal((await request(createServer())).headers[header], undefined);
});

function registeredReviewEnv(fingerprint) {
  return {
    HUB_LOCAL_REVIEW_REPOSITORY: 'fixture-owner/fixture-repo',
    HUB_REVIEW_INTAKE_DB: resolve('fixture-intake.sqlite'),
    HUB_REVIEW_INTAKE_OPERATOR_KEY: 'a'.repeat(64),
    HUB_REVIEW_INTAKE_TASK_ID: 'fixture-task',
    HUB_REVIEW_CORRECTION_CHECKOUT: resolve('fixture-checkout'),
    HUB_REVIEW_CORRECTION_GIT: process.execPath,
    HUB_REVIEW_CORRECTION_FILE: 'fixture.txt',
    HUB_REVIEW_CORRECTION_EXPECTED_SHA256: 'b'.repeat(64),
    HUB_GITHUB_LIVE_REVIEW_ENABLED: '1',
    HUB_GITHUB_CANARY_ENABLED: '1',
    HUB_GITHUB_INSTALLATION_ID: '10',
    HUB_GITHUB_OWNER_ID: '11',
    HUB_GITHUB_REPOSITORY_ID: '12',
    HUB_GITHUB_TOKEN_INSTALLATION_ID: '10',
    HUB_GITHUB_INSTALLATION_TOKEN: 'ghs_fixture',
    HUB_GITHUB_TOKEN_EXPIRES_AT: new Date(Date.now() + 60_000).toISOString(),
    HUB_REVIEW_REGISTERED_QUEUE_DB: resolve('fixture-queue.sqlite'),
    HUB_REVIEW_REGISTERED_RUNNER: 'fixture-runner',
    HUB_REVIEW_REGISTERED_FINGERPRINT: fingerprint,
    HUB_REVIEW_REGISTERED_REPO_ID: 'fixture-repo',
    HUB_REVIEW_REGISTERED_EXPECTED_BYTES: '10',
  };
}

test('validated review settings are reported separately from provider verification', async t => {
  const env = process.env;
  process.env = registeredReviewEnv(Array(32).fill('1A').join(':'));
  t.after(() => { process.env = env; });
  for (const requireRegistered of [false, true]) {
    const options = await loadLocalReviewOptions({ requireRegistered });
    const result = await request(createServer(undefined, options));
    assert.equal(result.status, 200);
    assert.equal(result.headers[header], `v1; runner-review=settings-validated; ${missing}`);
  }
  delete process.env.HUB_REVIEW_REGISTERED_RUNNER;
  await assert.rejects(loadLocalReviewOptions({ requireRegistered: true }), /登録 Runner/);
  process.env = { HUB_REVIEW_REGISTERED_QUEUE_DB: resolve('fixture-queue.sqlite') };
  await assert.rejects(loadLocalReviewOptions({ requireRegistered: true, installedLaunch: {
    executable: win32.join(applicationRoot, 'xpotato-hub.exe'),
    dataPath: win32.join(localAppData, 'Xpotato', 'data', 'hub', 'tasks.json'),
  } }, { run: async () => Buffer.from(`${sid}\r\n${localAppData}\r\n`) }), /Expected a local review repository/u);
});

test('the protected launch reader accepts only a current, protected synthetic record', async () => {
  const fingerprint = Array(32).fill('AB').join(':');
  const expected = launchRecord(fingerprint);
  const context = { applicationRoot, expectedOwnerSid: sid, binding: selector, fingerprint, queuePath: fixtureQueuePath };
  for (const [scenario, record, accepted] of [
    ['protected launch record', expected, true],
    ['unavailable', null, false],
    ['stale selector', { ...expected, profileId: 'previous-profile' }, false],
    ['stale queue path', { ...expected, queuePath: win32.join(applicationRoot, 'previous.sqlite') }, false],
    ['unprotected binding', expected, false],
    ['untrusted volume inheritable write', expected, false],
  ]) {
    const requests = [];
    const actual = await readProviderLaunchRecord(context, {
      async run(_executable, _args, input) {
        const [owner, ...paths] = Buffer.from(input.trim(), 'base64').toString('utf8').split('\n');
        requests.push([owner, paths.at(-1)]);
        return record ? selectorSnapshot(paths, record, scenario) : null;
      },
    });
    assert.deepEqual(requests, [[sid, win32.join(applicationRoot, 'provider-authority', 'provider-launch.json')]], scenario);
    assert.deepEqual(actual, accepted ? expected : null, scenario);
    if (accepted) assert.ok(Object.isFrozen(actual));
  }
});

test('stock Windows shortcut checks the protected selector only with registered review settings', { timeout: 5000 }, async t => {
  const [installer, launcher] = await Promise.all([
    readFile(new URL('../scripts/distribution/windows/hub.iss', import.meta.url), 'utf8'),
    readFile(new URL('../scripts/distribution/launcher.cjs', import.meta.url), 'utf8'),
  ]);
  assert.ok(installer.includes('#define HubInstallDir "{localappdata}\\Xpotato\\hub"'));
  const shortcut = installer.match(/^Name: "\{group\}\\Xpotato Hub"; Filename: "([^"]+)"; Parameters: "--data ""([^"]+)"" --port (\d+)"/mu);
  assert.ok(shortcut);
  const [, filename, tasks, port] = shortcut;
  const executable = filename.replace('{app}', applicationRoot);
  const dataPath = tasks.replace('{localappdata}', localAppData);
  const leaf = win32.join(applicationRoot, 'provider-owner-binding.json');
  const assetNames = hubAssets.filter(name => name.includes('/provider-owner-binding') || name.includes('/provider-grant-directory') ||
    name === 'apps/local-hub/provider-launch-record.mjs' ||
    name === 'apps/local-runner/windows-file-access-mask.mjs');
  assert.deepEqual(assetNames.sort(), [
    'apps/local-hub/provider-launch-record.mjs',
    'apps/local-runner/provider-grant-directory-policy.mjs',
    'apps/local-runner/provider-grant-directory-reader.mjs',
    'apps/local-runner/provider-owner-binding-windows.mjs',
    'apps/local-runner/provider-owner-binding.mjs',
    'apps/local-runner/windows-file-access-mask.mjs',
  ]);
  const env = process.env;
  t.after(() => { process.env = env; });
  const realRequire = createRequire(import.meta.url);
  const ownerKey = 'c'.repeat(64);
  const listenerSettings = { port: 4319, key: 'C:\\Fixture\\tls.key', cert: 'C:\\Fixture\\tls.crt' };

  for (const [scenario, expected, expectedReads] of [
    ['default with protected selector', 'unverified', 0],
    ['registered bridge', 'selector-validated', 2],
    ['registered bridge with owner', 'selector-validated', 2],
    ['other profile', 'unverified', 1],
    ['wrong SID', 'unverified', 2],
    ['untrusted volume owner', 'unverified', 2],
    ['untrusted volume add-subdirectory', 'unverified', 2],
    ['untrusted volume inheritable write', 'unverified', 2],
    ['missing binding', 'unverified', 2],
    ['unprotected binding', 'unverified', 2],
    ['unavailable profile', 'unverified', 1],
  ]) {
    const registered = scenario !== 'default with protected selector';
    const selectorValidated = expected === 'selector-validated';
    const owner = scenario === 'registered bridge with owner';
    process.env = registered ? {
      ...registeredReviewEnv(Array(32).fill('1A').join(':')),
      HUB_REVIEW_REGISTERED_PORT: String(listenerSettings.port),
      HUB_REVIEW_REGISTERED_TLS_KEY: listenerSettings.key,
      HUB_REVIEW_REGISTERED_TLS_CERT: listenerSettings.cert,
    } : {};
    if (owner) process.env.HUB_CODEX_LOGIN_OWNER_KEY = ownerKey;
    Object.assign(process.env, { LOCALAPPDATA: 'D:\\Wrong-Profile', USERPROFILE: 'D:\\Wrong-Profile' });
    const runtime = Object.assign(new EventEmitter(), { argv: [executable, executable, '--data', dataPath, '--port', port],
      execPath: executable, env: process.env });
    const ready = Promise.withResolvers();
    let server;
    let reads = 0;
    const readTarget = t.mock.fn(async () => ({ target: selector, registration: 'active' }));
    const login = { target: selector, available: async () => true, owner: t.mock.fn(async () => ({ state: 'idle' })) };
    const startLogin = t.mock.fn(async () => login);
    let requestedPaths;
    const windowsOptions = {
      async run(_executable, _args, input) {
        reads++;
        if (input === '') {
          if (scenario === 'unavailable profile') throw new Error('fixture profile unreadable');
          return Buffer.from(`${sid}\r\n${scenario === 'other profile' ? 'C:\\Other\\Local' : localAppData}\r\n`);
        }
        const [expectedSid, ...paths] = Buffer.from(input.trim(), 'base64').toString().split('\n');
        requestedPaths = [expectedSid, paths.at(-1)];
        if (scenario === 'missing binding') throw new Error('fixture binding absent');
        return selectorSnapshot(paths, selector, scenario);
      },
    };

    // Run the real launcher with synthetic SEA extraction and filesystem inputs.
    // Use the real options loader and Web routes with a synthetic review bridge.
    const seaRequire = name => {
      if (name === 'node:sea') return { isSea: () => true, getAssetKeys: () => [] };
      if (name === 'node:fs') return { mkdtempSync: () => 'embedded-fixture', rmSync() {},
        realpathSync: path => path, statSync: () => ({ isFile: () => true }) };
      if (name === 'node:module') return { createRequire: () => entry => {
        if (entry === './storage/store.mjs') return { async loadData(path) { assert.equal(path, dataPath); } };
        assert.equal(entry, './registered-review-lifecycle.mjs');
        return { createInstalledHubStartup: signal => createInstalledHubStartup(signal, {
          loadReviewOptions: options => loadLocalReviewOptions(options, windowsOptions),
          createListener(path, options, registration) {
            assert.equal(registered, true, scenario);
            assert.equal(path, dataPath);
            assert.deepEqual(registration, listenerSettings);
            assert.equal(typeof options.openRegisteredQueue, 'function');
            const { providerRegistration } = options;
            if (selectorValidated) {
              assert.equal(providerRegistration?.runner, selector.runnerId);
              assert.equal(typeof providerRegistration.readLaunchRecord, 'function');
            } else {
              assert.equal(providerRegistration, undefined, scenario);
            }
            const bridge = new EventEmitter();
            bridge.listen = address => {
              assert.deepEqual({ ...address }, { host: '127.0.0.1', port: 4319 });
              queueMicrotask(() => bridge.emit('listening'));
              return bridge;
            };
            bridge.address = () => ({ port: 4319 });
            return { server: bridge, port: registration.port,
              readRegisteredProviderTarget: providerRegistration && readTarget,
              startCodexLogin: providerRegistration && startLogin, closeQueue() {}, startReconciliation() {} };
          },
          createWebServer(path, options) {
            assert.equal(path, dataPath);
            server = createServer(path, options);
            server.listen = address => {
              assert.equal(address.host, '127.0.0.1');
              assert.equal(address.port, 4317);
              queueMicrotask(() => server.emit('listening'));
              return server;
            };
            server.address = () => ({ port: 4317 });
            return server;
          },
        }) };
      } };
      return realRequire(name);
    };
    const exited = runInNewContext(launcher, { require: seaRequire, process: runtime, AbortController,
      console: { log: ready.resolve, error: message => ready.reject(new Error(message)) } });
    try {
      await ready.promise;
      for (const method of ['HEAD', 'GET']) {
        const result = await request(server, { method });
        assert.equal(result.status, 200, scenario);
        const reviewDiagnostic = registered ? 'settings-validated' : 'not-configured';
        assert.equal(result.headers[header], `v1; runner-review=${reviewDiagnostic}; ${missing.replace('unverified', expected)}`, scenario);
        if (method === 'HEAD') assert.equal(result.body, '', scenario);
        assert.equal(result.body.includes('端末 fixture-device'), selectorValidated && method === 'GET', scenario);
        assert.equal(result.body.includes('management-codex-login'), owner && method === 'GET', scenario);
        assert.doesNotMatch(result.body, /導入済み|利用可能な CLI なし|ログインが必要|<td>(必要|不要)<\/td>/u, scenario);
      }
      assert.equal(readTarget.mock.callCount(), selectorValidated ? 1 : 0, scenario);
      assert.equal(startLogin.mock.callCount(), owner ? 1 : 0);
      if (registered) {
        const localOrigin = 'http://127.0.0.1:4317';
        const auth = (authorization, origin = localOrigin) => request(server, {
          method: 'POST', url: '/api/local/provider-login/codex/status',
          headersDistinct: { authorization: ['Bearer ' + authorization], origin: [origin], 'content-type': ['application/json'] },
          async *iterator() {
            const { runnerId, endpointId, profileId } = selector;
            yield Buffer.from(JSON.stringify({ runnerId, endpointId, profileId }));
          },
        });
        assert.equal((await auth(ownerKey, 'https://fixture.invalid')).status, owner ? 403 : 404);
        assert.equal((await auth('wrong')).status, owner ? 401 : 404);
        assert.equal(login.owner.mock.callCount(), 0);
        const result = await auth(ownerKey);
        assert.equal(result.status, owner ? 200 : 404);
        if (owner) assert.deepEqual(JSON.parse(result.body), { state: 'idle' });
        assert.equal(login.owner.mock.callCount(), owner ? 1 : 0);
      }
      assert.equal((await request(server, { method: 'POST', url: '/api/provider-setup/codex/recheck' })).status, 405);
      assert.equal(reads, expectedReads, scenario);
      assert.deepEqual(requestedPaths, expectedReads === 2 ? [sid, leaf] : undefined, scenario);
    } finally {
      runtime.emit('SIGINT');
      await exited;
    }
    assert.equal(runtime.exitCode, undefined);
  }
});

test('SEA Web orders registered review startup and cleans up on shutdown and startup errors', { timeout: 5000 }, async t => {
  const launcher = await readFile(new URL('../scripts/distribution/launcher.cjs', import.meta.url), 'utf8');
  const realRequire = createRequire(import.meta.url);
  const dataPath = win32.join(localAppData, 'tasks.json');
  const executable = win32.join(applicationRoot, 'xpotato-hub.exe');
  const configurationError = 'Could not configure registered Runner review. Check the complete local bridge configuration.';
  const serveError = 'Could not serve the application on the requested loopback port.';
  const registeredStartup = ['load registered review options', 'create bridge', 'bind bridge'];
  const configuredWeb = [...registeredStartup, 'start Codex login', 'create Web', 'bind Web'];
  const env = process.env;
  t.after(() => { process.env = env; });
  for (const [scenario, expected] of [
    ['no bridge', ['load local review options', 'create Web', 'bind Web', 'ready', 'close Web', 'closed Web', 'remove assets']],
    ['incomplete registration', ['load registered review options', configurationError, 'remove assets']],
    ['missing listener settings', ['load registered review options', 'create bridge', configurationError, 'remove assets']],
    ['bridge bind error', [...registeredStartup, configurationError, 'close queue', 'remove assets']],
    ['shutdown during bridge bind', [...registeredStartup, 'close bridge', 'closed bridge', 'close queue', 'remove assets']],
    ['shutdown during login setup', [...registeredStartup, 'start Codex login', 'close bridge', 'closed bridge', 'close queue', 'remove assets']],
    ['Web bind error', [...configuredWeb, serveError, 'close bridge', 'closed bridge', 'close queue', 'remove assets']],
    ['registered', [...configuredWeb, 'start reconciliation', 'ready', 'stop reconciliation',
      'close bridge', 'close Web', 'reconciliation stopped', 'closed bridge', 'closed Web', 'close queue', 'remove assets']],
  ]) {
    const events = [];
    const registered = scenario !== 'no bridge';
    const missingListenerSettings = scenario === 'missing listener settings';
    process.env = missingListenerSettings ? registeredReviewEnv(Array(32).fill('1A').join(':'))
      : registered ? { hub_review_registered_fixture: '' } : {};
    const runtime = Object.assign(new EventEmitter(), {
      argv: [executable, executable, '--data', dataPath], execPath: executable,
    });
    const readTarget = () => {};
    const login = {};
    const reviewOptions = { verifyCodexOwner: () => {}, providerRegistration: {} };
    const makeServer = (name, port) => Object.assign(new EventEmitter(), {
      listen(address) {
        events.push('bind ' + name);
        assert.deepEqual({ ...address }, { host: '127.0.0.1', port });
        queueMicrotask(() => {
          if (scenario === name + ' bind error') return this.emit('error', new Error('fixture address unavailable'));
          this.listening = true;
          if (name === 'bridge' && scenario === 'shutdown during bridge bind') runtime.emit('SIGINT');
          this.emit('listening');
        });
        return this;
      },
      close(done) {
        events.push('close ' + name);
        this.listening = false;
        queueMicrotask(() => {
          events.push('closed ' + name);
          done();
        });
      },
      address: () => ({ port }),
    });
    const fromApp = entry => {
      if (entry === './storage/store.mjs') return { async loadData(path) { assert.equal(path, dataPath); } };
      assert.equal(entry, './registered-review-lifecycle.mjs');
      return { createInstalledHubStartup: signal => createInstalledHubStartup(signal, {
        createListener(path, options, registration) {
          events.push('create bridge');
          assert.equal(path, dataPath);
          if (missingListenerSettings) return createRegisteredReviewListener(path, options, registration);
          assert.equal(options, reviewOptions);
          return {
            server: makeServer('bridge', 4319), port: 4319, readRegisteredProviderTarget: readTarget,
            async startCodexLogin() {
              events.push('start Codex login');
              if (scenario === 'shutdown during login setup') runtime.emit('SIGINT');
              return login;
            },
            startReconciliation() {
              events.push('start reconciliation');
              return async () => {
                events.push('stop reconciliation');
                await Promise.resolve();
                events.push('reconciliation stopped');
              };
            },
            closeQueue() { events.push('close queue'); },
          };
        },
        async loadReviewOptions(options) {
          events.push(options.requireRegistered ? 'load registered review options' : 'load local review options');
          assert.equal(options.requireRegistered, registered);
          assert.deepEqual({ ...options.installedLaunch }, { executable, dataPath });
          if (scenario === 'incomplete registration' || missingListenerSettings) {
            return loadLocalReviewOptions(options, { async run() { throw new Error('fixture profile unavailable'); } });
          }
          return reviewOptions;
        },
        createWebServer(path, options) {
          events.push('create Web');
          assert.equal(path, dataPath);
          assert.equal(options.providerRegistration, reviewOptions.providerRegistration);
          assert.equal(options.verifyCodexOwner, reviewOptions.verifyCodexOwner);
          assert.equal(options.readRegisteredProviderTarget, registered ? readTarget : undefined);
          assert.equal(options.codexLogin, registered ? login : undefined);
          return makeServer('Web', 4317);
        },
      }) };
    };
    const require = name => {
      if (name === 'node:sea') return { isSea: () => true, getAssetKeys: () => [] };
      if (name === 'node:fs') return { mkdtempSync: () => 'embedded-fixture',
        realpathSync: path => path, statSync: () => ({ isFile: () => true }),
        rmSync() { events.push('remove assets'); } };
      if (name === 'node:module') return { createRequire: () => fromApp };
      return realRequire(name);
    };
    await runInNewContext(launcher, { require, process: runtime, AbortController, console: {
      log(message) {
        if (message.startsWith('Xpotato Hub:')) {
          events.push('ready');
          queueMicrotask(() => runtime.emit('SIGINT'));
        }
      },
      error: message => events.push(message),
    } });
    assert.deepEqual(events, expected, scenario);
    assert.equal(runtime.exitCode, expected.includes(configurationError) || expected.includes(serveError) ? 1 : undefined, scenario);
    assert.deepEqual(runtime.eventNames(), [], scenario);
  }
});

test('the provider writer and stock SEA mode share protected enrollment and fail before binding', async t => {
  const launcher = await readFile(new URL('../scripts/distribution/launcher.cjs', import.meta.url), 'utf8');
  const realRequire = createRequire(import.meta.url);
  const executable = win32.join(applicationRoot, 'xpotato-hub.exe');
  const dataPath = win32.join(localAppData, 'Xpotato', 'data', 'hub', 'tasks.json');
  const fingerprint = Array(32).fill('AB').join(':');
  const env = { ...registeredReviewEnv(fingerprint), HUB_REVIEW_REGISTERED_QUEUE_DB: fixtureQueuePath,
    HUB_CODEX_LOGIN_OWNER_KEY: 'a'.repeat(64), HUB_RUNNER_SCHEDULE_DB: fixtureQueuePath };
  const saved = process.env;
  process.env = env;
  t.after(() => { process.env = saved; });
  let record;
  let acl;
  const windowsOptions = { async run(_exe, _args, input) {
    if (!input) return Buffer.from(`${sid}\r\n${localAppData}\r\n`);
    const [owner, ...paths] = Buffer.from(input.trim(), 'base64').toString().split('\n');
    assert.equal(owner, sid);
    if (paths.at(-1).endsWith('provider-owner-binding.json')) return selectorSnapshot(paths, selector, acl);
    assert.equal(paths.at(-1), win32.join(applicationRoot, 'provider-authority', 'provider-launch.json'));
    return record && selectorSnapshot(paths, JSON.parse(record), acl);
  } };
  const now = Date.now();
  const queue = openHub(':memory:', () => now);
  t.after(() => queue.close());
  const writer = () => writeProviderLaunchRecord('fixture-owner', env, { windowsOptions, openQueue(path, options) {
    assert.equal(path, fixtureQueuePath);
    assert.deepEqual(options, { readOnly: true });
    return { ...queue, close() {} };
  } });
  const identity = { fingerprint, validFrom: now - 1000, validTo: now + 60_000 };
  queue.join(identity, queue.invite(selector.runnerId).token);
  queue.approve(selector.runnerId, fingerprint);
  await assert.rejects(writer(), /active Windows provider enrollment/u);
  queue.bindWindowsProviderTarget(selector.runnerId, fingerprint, selector.endpointId, selector.profileId);
  const published = await writer();
  assert.deepEqual(JSON.parse(published), launchRecord(fingerprint, queue.correctionQueueId()));

  for (const scenario of [
    'valid', 'missing record', 'stock volume ACL', 'wrong queue', 'copied executable', 'caller data',
    'queue override', 'runner override', 'fingerprint override',
  ]) {
    process.env = { ...env, HUB_LOCAL_REVIEW_REPOSITORY: fixtureQueuePath, HUB_RUNNER_PILOT_SNAPSHOT: fixtureQueuePath };
    if (scenario === 'queue override') process.env.HUB_REVIEW_REGISTERED_QUEUE_DB = 'C:\\other\\queue.sqlite';
    if (scenario === 'runner override') process.env.HUB_REVIEW_REGISTERED_RUNNER = 'other-runner';
    if (scenario === 'fingerprint override') {
      process.env.HUB_REVIEW_REGISTERED_FINGERPRINT = Array(32).fill('CD').join(':');
    }
    record = scenario === 'missing record' ? undefined : published;
    acl = scenario === 'stock volume ACL' ? 'untrusted volume add-subdirectory' : undefined;
    const execPath = scenario === 'copied executable' ? 'C:\\copy\\xpotato-hub.exe' : executable;
    const argv = [execPath, execPath, 'provider', '--port', '0'];
    if (scenario === 'caller data') argv.push('--data', dataPath);
    const runtime = Object.assign(new EventEmitter(), { argv, execPath });
    const events = [];
    const fakeServer = port => Object.assign(new EventEmitter(), {
      listen(address) {
        assert.equal(address.host, '127.0.0.1');
        this.listening = true;
        events.push(port);
        queueMicrotask(() => this.emit('listening'));
        return this;
      },
      address: () => ({ port }),
      close(done) { this.listening = false; done(); },
    });
    const require = name => {
      if (name === 'node:sea') return { isSea: () => true, getAssetKeys: () => [] };
      if (name === 'node:fs') return { mkdtempSync: () => 'embedded-fixture', rmSync() {} };
      if (name === 'node:module') return { createRequire: () => entry => {
        assert.equal(entry, './registered-review-lifecycle.mjs');
        return { createInstalledHubStartup: signal => createInstalledHubStartup(signal, {
          loadReviewOptions() { assert.fail('Provider mode must use protected provisioning'); },
          loadProviderOptions: (launch, env) => loadInstalledProviderOptions(launch, env, windowsOptions),
          validateProviderData(path) { assert.equal(path, dataPath); },
          createListener(path, options) {
            assert.equal(path, dataPath);
            assert.equal(options.providerOnly, true);
            return {
              server: fakeServer(4319), port: 4319,
              async checkStartupAuthority() {
                assert.deepEqual(await options.providerRegistration.readLaunchRecord(), JSON.parse(published));
                if (scenario === 'wrong queue') throw new Error('Queue mismatch fixture');
              },
              startCodexLogin() {}, startReconciliation() {}, closeQueue() { events.push('closed queue'); },
            };
          },
          createWebServer(path, options) {
            assert.equal(path, dataPath);
            assert.equal(options.runnerScheduleDbPath, undefined);
            assert.equal(options.runnerSnapshotPath, undefined);
            assert.equal(options.reviewRepo, undefined);
            return fakeServer(4317);
          },
        }) };
      } };
      return realRequire(name);
    };
    await runInNewContext(launcher, { require, process: runtime, AbortController, console: {
      log() { queueMicrotask(() => runtime.emit('SIGINT')); },
      error() { events.push('error'); },
    } });
    if (scenario === 'valid') assert.deepEqual(events, [4319, 4317, 'closed queue']);
    else {
      assert.deepEqual(events, scenario === 'wrong queue' ? ['error', 'closed queue'] : ['error']);
      assert.equal(runtime.exitCode, 1, scenario);
    }
  }
});

function findOpenSsl() {
  const windows = process.platform === 'win32';
  const override = process.env.HUB_OPENSSL_TEST_EXE;
  const executable = override || (windows ? 'openssl.exe' : 'openssl');
  const candidates = basename(executable) === executable
    ? (process.env.PATH ?? '').split(delimiter).map(directory =>
      resolve(windows ? directory.replace(/^"(.*)"$/u, '$1') : directory, executable))
    : [resolve(executable)];
  if (windows && !override) {
    candidates.unshift('C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe');
  }
  return candidates.find(candidate => spawnSync(candidate, ['version'], { stdio: 'ignore' }).status === 0);
}

test('Runner reports registration for the bound Windows provider target', { timeout: 15000 }, async t => {
  const openssl = findOpenSsl();
  if (!openssl) return t.skip('OpenSSL is required for synthetic TLS');
  const tlsEnv = { ...fixtureEnvironment(process.env.TEMP), RANDFILE: '' };
  const tls = certificate(openssl, tlsEnv);
  const enrolled = certificate(openssl, tlsEnv);
  const cert = new X509Certificate(enrolled.cert);
  const fingerprint = cert.fingerprint256;
  const identity = {
    fingerprint,
    validFrom: Date.parse(cert.validFrom),
    validTo: Date.parse(cert.validTo),
  };
  const now = Date.now();
  const queue = openHub(':memory:', () => now);
  const startup = createInstalledHubStartup(new AbortController().signal);
  const pinned = { ...selector, certificateFingerprint: fingerprint };
  const agent = new Agent({ maxCachedSessions: 0 });
  let started;

  try {
    try {
      started = await startup.start({ dataPath: ':memory:', port: 0 }, {
        registration: null,
        webOptions: {},
        diagnostic: { port: 0, tls, pinnedTarget: pinned, openQueue: () => queue },
      });
    } catch (error) {
      if ((error.code === 'EACCES' || error.code === 'EPERM') &&
          error.syscall === 'listen' && error.address === '127.0.0.1' && error.port === 0) {
        return t.skip(`Loopback listen is prohibited (${error.code})`);
      }
      throw error;
    }

    const webAddress = started.server.address();
    const diagnosticAddress = started.diagnosticServer.address();
    assert.equal(webAddress.address, '127.0.0.1');
    assert.equal(diagnosticAddress.address, '127.0.0.1');

    const webStatus = await new Promise((resolve, reject) => {
      const request = httpRequest({ hostname: webAddress.address, port: webAddress.port, agent: false }, response => {
        response.once('error', reject);
        response.once('end', () => resolve(response.statusCode));
        response.resume();
      });
      request.once('error', reject);
      request.end();
    });
    assert.equal(webStatus, 302);

    const endpoint = { url: `https://${diagnosticAddress.address}:${diagnosticAddress.port}`, ca: tls.cert };
    const send = (action, body, credentials = enrolled) => runnerRequest({ ...endpoint, ...credentials }, action, body, agent);

    const { token } = queue.invite(pinned.runnerId);
    await assert.rejects(send('join', { token }), { status: 404 });
    assert.equal(queue.join(identity, token).state, 'pending');
    queue.approve(pinned.runnerId, fingerprint);
    assert.deepEqual(await send(providerStatus), { registered: false });
    queue.bindWindowsProviderTarget(pinned.runnerId, fingerprint, pinned.endpointId, pinned.profileId);
    assert.deepEqual(await send(providerStatus), { registered: true });
    await assert.rejects(send(providerStatus, undefined, {}), { status: 401 });
    await assert.rejects(send(providerStatus, undefined, certificate(openssl, tlsEnv)), { status: 403 });
    await assert.rejects(send('status'), { status: 404 });
    await assert.rejects(send(codexLoginAction, { state: 'probe' }), { status: 404 });
    queue.revoke(pinned.runnerId);
    await assert.rejects(send(providerStatus), { status: 403 });
  } finally {
    agent.destroy();
    try {
      await startup.stop();
    } finally {
      await started?.lifetime;
    }
  }
});

test('the existing registered review listener serves redacted provider status to the same active Runner',
  { timeout: 15000 }, async t => {
    const openssl = findOpenSsl();
    if (!openssl) return t.skip('OpenSSL is required for synthetic TLS');
    const tlsEnv = { ...fixtureEnvironment(process.env.TEMP), RANDFILE: '' };
    const tls = certificate(openssl, tlsEnv);
    const enrolled = certificate(openssl, tlsEnv);
    const another = certificate(openssl, tlsEnv);
    const cert = new X509Certificate(enrolled.cert);
    const fingerprint = cert.fingerprint256;
    const env = process.env;
    const tlsKey = 'C:\\Fixture\\tls.key';
    const tlsCert = 'C:\\Fixture\\tls.crt';
    const ownerKey = 'c'.repeat(64);
    process.env = { ...registeredReviewEnv(fingerprint), HUB_REVIEW_REGISTERED_PORT: '0',
      HUB_REVIEW_REGISTERED_TLS_KEY: tlsKey, HUB_REVIEW_REGISTERED_TLS_CERT: tlsCert,
      HUB_CODEX_LOGIN_OWNER_KEY: ownerKey };
    if (process.platform === 'win32') process.env.HUB_REVIEW_REGISTERED_QUEUE_DB = fixtureQueuePath;
    t.after(() => { process.env = env; });

    let now = Date.now();
    const queue = openHub(':memory:', () => now);
    let bridge;
    const agent = new Agent({ maxCachedSessions: 0 });
    t.after(() => {
      agent.destroy();
      if (bridge) bridge.closeQueue();
      else queue.close();
    });
    let currentSelector = selector;
    let duringSelectorRead;
    let currentLaunch = launchRecord(fingerprint, queue.correctionQueueId());
    const readLaunchRecord = t.mock.fn(() => currentLaunch);
    const dataPath = win32.join(localAppData, 'Xpotato', 'data', 'hub', 'tasks.json');
    const protectedDirectory = win32.join(applicationRoot, 'provider-authority');
    const { provider, version, digest } = PROVIDER_RELEASE_CATALOG.find(release => release.provider === 'codex');
    const antigravity = PROVIDER_RELEASE_CATALOG.find(release => release.provider === 'google-antigravity');
    const target = { runnerId: selector.runnerId, endpointId: selector.endpointId, profileId: selector.profileId };
    let accountConsent = true;
    let grantDeadline = Date.now() + 120_000;
    let antigravityGrants = [];
    let duringGrantRead;
    const options = await loadLocalReviewOptions({ requireRegistered: true,
      installedLaunch: { executable: win32.join(applicationRoot, 'xpotato-hub.exe'), dataPath },
    }, { async run(_executable, _args, input) {
      if (!input) return Buffer.from(`${sid}\r\n${localAppData}\r\n`);
      const [expectedSid, ...paths] = Buffer.from(input.trim(), 'base64').toString().split('\n');
      assert.equal(expectedSid, sid);
      if (paths.at(-1) === win32.join(applicationRoot, 'provider-authority', 'provider-launch.json')) {
        const record = readLaunchRecord();
        return record && selectorSnapshot(paths, record);
      }
      if (paths.at(-1) === win32.join(protectedDirectory, 'provider-setup-grants.json')) {
        duringGrantRead?.();
        const grants = ['provider-setup', 'provider-account-consent'].map(operation => ({
          scope: { ...target, executionIdentity: sid, certificateFingerprint: fingerprint, provider, version, digest,
            installMode: 'user', userDataDirectory: protectedDirectory, operation },
          grantedBy: currentLaunch.grantOwnerId, expiresAtMs: grantDeadline,
          state: operation === 'provider-setup' || accountConsent ? 'active' : 'revoked',
        }));
        return selectorSnapshot(paths, { schemaVersion: 1, grants: [...grants, ...antigravityGrants] });
      }
      assert.equal(paths.at(-1), win32.join(applicationRoot, 'provider-owner-binding.json'));
      await duringSelectorRead?.();
      return selectorSnapshot(paths, currentSelector);
    } });
    assert.equal(typeof options.openRegisteredQueue, 'function');
    // The loader validates queue settings using host path conventions.
    if (process.platform !== 'win32') {
      options.providerRegistration.readLaunchRecord = readLaunchRecord;
      options.providerRegistration.readLoginDeadline = () => accountConsent ? grantDeadline : undefined;
    }
    const readFileSync = fs.readFileSync;
    let queueOpens = 0;
    const mockRead = t.mock.method(fs, 'readFileSync', (path, ...args) => {
      if (path === tlsKey) return Buffer.from(tls.key);
      if (path === tlsCert) return Buffer.from(tls.cert);
      return readFileSync(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      // Only fixture inputs differ from the launcher: TLS material and backing
      // storage are in memory. The server checks the presented TLS identity.
      bridge = createRegisteredReviewListener(dataPath, {
        ...options, verifyCodexOwner: undefined, openRegisteredQueue() { queueOpens++; return queue; },
      }, { port: 0, key: tlsKey, cert: tlsCert });
    } finally {
      mockRead.mock.restore();
      syncBuiltinESMExports();
    }
    // Run real TLS and HTTP over paired streams so the fixture also runs in
    // environments where even loopback TCP connections are blocked.
    let remoteAddress = '127.0.0.1';
    bridge.server.prependListener('secureConnection', socket => {
      Object.defineProperties(socket, { localAddress: { value: '127.0.0.1' }, remoteAddress: { value: remoteAddress } });
    });
    agent.createConnection = options => {
      const side = () => new Duplex({
        read() {},
        write(chunk, _encoding, callback) { this.peer.push(chunk); callback(); },
        final(callback) { this.peer.push(null); callback(); },
        destroy(error, callback) { this.peer.push(null); callback(error); },
      });
      const client = side();
      const peer = side();
      client.peer = peer;
      peer.peer = client;
      bridge.server.emit('connection', peer);
      return tlsConnect({ ...options, socket: client });
    };
    const endpoint = { url: 'https://127.0.0.1:4319', ca: tls.cert };
    const send = (action, body, client = enrolled) => runnerRequest({ ...endpoint, ...client }, action, body, agent);
    const readObservations = t.mock.fn(() => []);
    const managementServer = createServer(dataPath, {
      ...options,
      readRegisteredProviderTarget: bridge.readRegisteredProviderTarget,
      readProviderObservations: readObservations,
    });
    const expectManagementTarget = async (registration = null, setupApproved = false) => {
      const result = await request(managementServer, { method: 'GET' });
      assert.equal(result.status, 200);
      assert.equal(result.body.includes('端末 fixture-device / プロファイル fixture-profile / Runner fixture-runner'), registration !== null);
      assert.equal(result.body.includes('照会対象の登録情報を確認できません。'), registration === null);
      assert.equal(result.body.includes('class="management-registration">失効<'), registration === 'revoked');
      assert.equal(result.body.includes('class="management-registration">期限切れ<'), registration === 'expired');
      const inactive = registration === 'revoked' || registration === 'expired';
      assert.equal((result.body.match(/<td>未確認<\/td>/gu) ?? []).length, inactive ? 0 : 6);
      if (registration === null) assert.doesNotMatch(result.body, /fixture-(device|profile|runner)|changed/u);
      assert.doesNotMatch(result.body, /導入済み|利用可能な CLI なし|<td>(必要|不要)<\/td>/u);
      assert.equal(/Google Antigravity CLI<br><small>セットアップと認証確認の承認あり<\/small>/u.test(result.body), setupApproved);
      for (const privateValue of [sid, fingerprint, antigravity.digest, protectedDirectory]) {
        assert.ok(!result.body.includes(privateValue));
      }
    };

    await expectManagementTarget();
    await assert.rejects(send(providerStatus, {}, {}), { status: 401 });
    const pending = await send('join', { token: queue.invite(selector.runnerId).token });
    assert.equal(pending.state, 'pending');
    await assert.rejects(send(providerStatus), { status: 403 });
    await expectManagementTarget();
    assert.deepEqual(await send('status'), pending);
    const active = queue.approve(selector.runnerId, fingerprint);
    assert.deepEqual(await send(providerStatus), { registered: false });
    await expectManagementTarget();
    assert.equal(readLaunchRecord.mock.callCount(), 0);
    queue.bindWindowsProviderTarget(selector.runnerId, fingerprint, selector.endpointId, selector.profileId);
    assert.deepEqual(await send(providerStatus), { registered: true });
    await expectManagementTarget('active');
    const validLaunch = currentLaunch;
    if (process.platform === 'win32') {
      const grants = ['provider-setup', 'provider-account-consent'].map(operation => ({
        scope: { ...target, executionIdentity: sid, certificateFingerprint: fingerprint, provider: antigravity.provider,
          version: antigravity.version, digest: antigravity.digest, installMode: 'user',
          userDataDirectory: protectedDirectory, operation },
        grantedBy: validLaunch.grantOwnerId, expiresAtMs: grantDeadline, state: 'active',
      }));
      const [setupGrant, accountGrant] = grants;
      antigravityGrants = [setupGrant];
      await expectManagementTarget('active');
      const { body: setupOnlyBody } = await request(managementServer, { method: 'GET' });
      assert.match(setupOnlyBody, /Google Antigravity CLI<br><small>CLI セットアップの承認あり<\/small><\/th>/u);
      for (const invalidAccountGrant of [
        { ...accountGrant, state: 'revoked' },
        { ...accountGrant, expiresAtMs: Date.now() - 1 },
        { ...accountGrant, grantedBy: 'another-owner' },
        { ...accountGrant, scope: { ...accountGrant.scope, digest } },
      ]) {
        antigravityGrants = [setupGrant, invalidAccountGrant];
        await expectManagementTarget('active');
      }
      antigravityGrants = grants;
      await expectManagementTarget('active', true);
      const priorTime = now;
      duringGrantRead = () => { now = Date.parse(cert.validTo); };
      await expectManagementTarget('expired');
      duringGrantRead = undefined;
      now = priorTime;
      const action = 'provider-observation';
      const { ticket } = await send(action, { phase: 'begin', ...target, provider: antigravity.provider,
        version: antigravity.version, digest: antigravity.digest });
      assert.deepEqual(await send(action, { phase: 'finish', provider: antigravity.provider,
        ticket, installation: 'installed', account: 'auth-required' }), { recorded: true });
      const { body } = await request(managementServer, { method: 'GET' });
      assert.match(body, /Google Antigravity CLI<br><small>セットアップと認証確認の承認あり<\/small><\/th><td>導入済み<\/td><td>必要<br><small>公式 CLI 側の操作が必要<\/small><\/td>/u);
      assert.ok(![ticket, fingerprint, antigravity.digest, protectedDirectory].some(value => body.includes(value)));
      antigravityGrants = [];
      await expectManagementTarget('active');
    }
    assert.deepEqual(await bridge.readProviderLaunchRecord(), validLaunch);
    currentLaunch = { ...validLaunch, queueId: fixtureQueueId };
    assert.equal(await bridge.readProviderLaunchRecord(), null);
    currentLaunch = null;
    assert.equal(await bridge.readProviderLaunchRecord(), null);
    currentLaunch = validLaunch;
    assert.deepEqual(await send('status'), active);
    await assert.rejects(send('claim'), { status: 403 });
    assert.equal(await send('claim', { correctionProfile: CORRECTION_PROFILE }), null);
    await assert.rejects(send(providerStatus, { runner: selector.runnerId }), { status: 400 });

    const otherRunner = 'other-enrolled-runner';
    const otherFingerprint = new X509Certificate(another.cert).fingerprint256;
    await send('join', { token: queue.invite(otherRunner).token }, another);
    queue.approve(otherRunner, otherFingerprint);
    assert.equal((await send('status', {}, another)).state, 'active');
    await assert.rejects(send(providerStatus, {}, another), { status: 403 });
    await t.test('provider-only startup checks the live queue and exposes only provider routes', async () => {
      const mockRead = t.mock.method(fs, 'readFileSync', (path, ...args) => {
        if (path === tlsKey) return Buffer.from(tls.key);
        if (path === tlsCert) return Buffer.from(tls.cert);
        return readFileSync(path, ...args);
      });
      syncBuiltinESMExports();
      let providerBridge;
      try {
        providerBridge = createRegisteredReviewListener(dataPath, {
          ...options, reviewIntake: undefined, providerOnly: true,
          openRegisteredQueue: () => ({ ...queue, close() {} }),
        }, { port: 0, key: tlsKey, cert: tlsCert });
      } finally {
        mockRead.mock.restore();
        syncBuiltinESMExports();
      }
      const originalBridge = bridge;
      try {
        bridge = providerBridge;
        bridge.server.prependListener('secureConnection', socket => {
          Object.defineProperties(socket, { localAddress: { value: '127.0.0.1' }, remoteAddress: { value: '127.0.0.1' } });
        });
        currentLaunch = { ...validLaunch, queueId: fixtureQueueId };
        await assert.rejects(bridge.checkStartupAuthority(), /active queue/u);
        currentLaunch = validLaunch;
        await bridge.checkStartupAuthority();
        assert.deepEqual(await send(providerStatus), { registered: true });
        await assert.rejects(send(providerStatus, {}, another), { status: 403 });
        for (const action of ['join', 'status', 'claim', 'start', 'result']) {
          await assert.rejects(send(action), { status: 404 });
        }
        currentLaunch = null;
        assert.deepEqual(await send(providerStatus), { registered: false });
      } finally {
        currentLaunch = validLaunch;
        providerBridge.closeQueue();
        bridge = originalBridge;
      }
    });
    await t.test('ordinary Management and registered mTLS complete a one-use App Server challenge', async t => {
      await assert.rejects(send(codexLoginAction, { state: 'probe' }), { status: 404 });
      const codexLogin = await bridge.startCodexLogin();
      assert.ok(codexLogin);
      const server = createServer(dataPath, { ...options, readRegisteredProviderTarget: bridge.readRegisteredProviderTarget, codexLogin });
      const agent = new HttpAgent();
      t.after(() => agent.destroy());
      agent.createConnection = () => connectStreams(server, { localPort: 4317, remoteAddress: '127.0.0.1',
        destroySoon() { this.end(); } });
      const origin = 'http://127.0.0.1:4317';
      const call = (path, options, body) => new Promise((resolve, reject) => {
        const req = httpRequest(origin + path, { agent, ...options }, async res => {
          try {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            assert.equal(res.headers['cache-control'], 'no-store');
            resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() });
          } catch (error) {
            reject(error);
          }
        });
        req.on('error', reject);
        req.end(body);
      });
      const management = async () => (await call('/management')).text;
      const api = async (action, body = target, overrides = {}) => {
        const response = await call('/api/local/provider-login/codex/' + action, {
          method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json',
            Authorization: 'Bearer ' + ownerKey, ...overrides },
        }, JSON.stringify(body));
        return { status: response.status, body: JSON.parse(response.text) };
      };
      assert.doesNotMatch(await management(), /management-codex-login/u);
      assert.equal((await api('start')).status, 403);
      await assert.rejects(send(codexLoginAction, { state: 'probe' }, {}), { status: 401 });
      await assert.rejects(send(codexLoginAction, { state: 'probe' }, another), { status: 403 });
      remoteAddress = '100.64.0.5';
      try {
        await assert.rejects(send(codexLoginAction, { state: 'probe' }), { status: 404 });
      } finally {
        remoteAddress = '127.0.0.1';
      }
      const profile = await send(codexLoginAction, { state: 'probe' });
      const runnerReady = { state: 'ready', profileToken: profile.profileToken };
      await assert.rejects(send(codexLoginAction, { ...runnerReady, executable: 'C:\\other.exe' }), { status: 400 });
      await assert.rejects(send(codexLoginAction, { ...runnerReady, profileToken: 'wrong-profile' }), { status: 409 });
      const unavailable = createCodexLoginPoll(send, execution => prepareCodexLogin({
        codexHome: win32.join(protectedDirectory, 'different-profile'),
      }, execution));
      await unavailable();
      assert.doesNotMatch(await management(), /management-codex-login/u);
      assert.equal((await api('start')).status, 403);

      const calls = [];
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), pid: 1, exitCode: null, signalCode: null,
        kill() { this.emit('close'); },
      });
      let signedIn = false;
      let confirmed;
      const completionRead = new Promise(resolve => { confirmed = resolve; });
      const sendRpc = message => child.stdout.write(JSON.stringify(message) + '\n');
      child.stdin.on('data', data => {
        const { id, method, params } = JSON.parse(data);
        calls.push(method);
        if (method === 'initialize') sendRpc({ id, result: { userAgent: 'fixture' } });
        if (method === 'account/read') {
          assert.deepEqual(params, { refreshToken: false });
          if (signedIn) {
            confirmed(() => sendRpc({ id, result: { requiresOpenaiAuth: true, account: { type: 'chatgpt' } } }));
          } else sendRpc({ id, result: { requiresOpenaiAuth: true, account: null } });
        }
        if (method === 'account/login/start') {
          assert.deepEqual(params, { type: 'chatgptDeviceCode' });
          sendRpc({ id, result: { type: 'chatgptDeviceCode', loginId: 'fixture-login',
            verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'FIXTURE-123' } });
        }
        if (method === 'account/login/cancel') sendRpc({ id, result: {} });
      });
      let spawnCount = 0;
      const poll = createCodexLoginPoll(send, prepared => {
        assert.equal(prepared.codexHome, win32.join(protectedDirectory, 'codex-home'));
        assert.equal(prepared.executionIdentity, sid);
        return { isCurrent: () => true, spawnChild() { spawnCount++; return child; } };
      }, { wait: () => new Promise(resolve => setTimeout(resolve, 5)) });
      await poll();
      assert.match(await management(), /management-codex-login/u);
      assert.equal(spawnCount, 0);
      for (const action of ['start', 'status']) {
        assert.equal((await api(action, target, { Authorization: 'Bearer wrong', 'Tailscale-User-Login': 'fixture-owner' })).status, 401);
        assert.equal((await api(action, target, { Origin: 'https://fixture.invalid' })).status, 403);
        assert.equal((await api(action, { ...target, profileId: 'other-profile' })).status, 403);
        assert.equal((await api(action, { ...target, codexHome: 'C:\\other' })).status, 400);
      }
      assert.deepEqual(await api('start'), { status: 200, body: { state: 'queued' } });
      assert.deepEqual(await api('start'), { status: 200, body: { state: 'queued' } });
      const active = poll();
      async function expectState(state) {
        for (let i = 0; i < 100; i++) {
          const { body } = await api('status');
          if (body.state === state) return body;
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.fail(`Missing status ${state}`);
      }
      try {
        const waiting = await expectState('waiting');
        assert.equal(waiting.code, 'FIXTURE-123');
        assert.equal(waiting.verificationUrl, 'https://auth.openai.com/codex/device');
        assert.equal((await api('status', target, { Authorization: 'Bearer wrong' })).body.code, undefined);
        await assert.rejects(send(codexLoginAction, runnerReady, another), { status: 403 });
        assert.equal(queue.claimCodexLoginIntent({ fingerprint, validFrom: Date.parse(cert.validFrom),
          validTo: Date.parse(cert.validTo) }, currentLaunch), false);
        assert.deepEqual(await send(codexLoginAction, runnerReady), {});
        assert.doesNotMatch(await management(), /FIXTURE-123/u);
        signedIn = true;
        sendRpc({ method: 'account/login/completed', params: { success: true, loginId: 'wrong-login' } });
        assert.equal((await api('status')).body.state, 'waiting');
        sendRpc({ method: 'account/login/completed', params: { success: true, loginId: 'fixture-login' } });
        const finishRead = await completionRead;
        assert.deepEqual(await expectState('confirming'), { state: 'confirming' });
        finishRead();
        await active;
        assert.deepEqual(await api('status'), { status: 200, body: { state: 'completed' } });
        assert.equal(spawnCount, 1);
        assert.deepEqual(calls, ['initialize', 'initialized', 'account/read', 'account/login/start', 'account/read']);
        accountConsent = false;
        assert.equal((await api('start')).status, 403);
        assert.equal((await api('status')).status, 403);
        assert.doesNotMatch(await management(), /management-codex-login/u);
        accountConsent = true;
        grantDeadline = Date.now() - 1;
        await assert.rejects(send(codexLoginAction, runnerReady), { status: 403 });
        assert.equal((await api('start')).status, 403);
      } finally {
        accountConsent = true;
        grantDeadline = Date.now() - 1;
        await active;
      }
    });
    for (const field of ['runnerId', 'endpointId', 'profileId']) {
      currentSelector = { ...selector, [field]: 'changed' };
      assert.deepEqual(await send(providerStatus), { registered: false });
      await expectManagementTarget();
    }
    currentSelector = selector;
    duringSelectorRead = () => { throw new Error('fixture selector unavailable'); };
    await expectManagementTarget();
    duringSelectorRead = undefined;
    await expectManagementTarget('active');
    remoteAddress = '100.64.0.5';
    await assert.rejects(send(providerStatus), { status: 404 });
    remoteAddress = '127.0.0.1';
    duringSelectorRead = t.mock.fn();
    const management = await request(managementServer);
    assert.equal(duringSelectorRead.mock.callCount(), 0);
    duringSelectorRead = undefined;
    assert.equal(management.headers[header], `v1; runner-review=settings-validated; ${missing.replace('unverified', 'selector-validated')}`);
    const publicStatus = await request(createServer(dataPath, options), { method: 'POST', url: `/runner/v1/${providerStatus}` });
    assert.equal(publicStatus.status, 405);
    assert.doesNotMatch(publicStatus.body, /registered|fixture-runner/u);
    const tailnet = await request(createView({ listenIP: '100.64.0.4', listenPort: 4318, backendPort: 4317 }), {
      method: 'POST', url: `/runner/v1/${providerStatus}`,
      headers: { host: '100.64.0.4:4318' }, rawHeaders: ['Host', '100.64.0.4:4318'],
      socket: { localAddress: '100.64.0.4', remoteAddress: '100.64.0.5' },
    });
    assert.equal(tailnet.status, 403);
    assert.equal(tailnet.headers[header], undefined);

    const priorTime = now;
    duringSelectorRead = () => { now = Date.parse(cert.validTo); };
    await expectManagementTarget('expired');
    duringSelectorRead = undefined;
    await assert.rejects(send(providerStatus), { status: 403 });
    await assert.rejects(send('status'), { status: 403 });
    await assert.rejects(send('claim', { correctionProfile: CORRECTION_PROFILE }), { status: 403 });
    now = priorTime;
    await expectManagementTarget('active');
    duringSelectorRead = () => queue.revoke(selector.runnerId);
    await assert.rejects(send(providerStatus), { status: 403 });
    duringSelectorRead = undefined;
    await expectManagementTarget('revoked');
    assert.equal(await bridge.readProviderLaunchRecord(), null);
    now = Date.parse(cert.validTo);
    await expectManagementTarget('revoked');
    now = priorTime;
    await assert.rejects(send(providerStatus), { status: 403 });
    await assert.rejects(send('status'), { status: 403 });
    await assert.rejects(send('claim', { correctionProfile: CORRECTION_PROFILE }), { status: 403 });
    options.providerRegistration.fingerprint = otherFingerprint;
    await expectManagementTarget();
    options.providerRegistration.fingerprint = fingerprint;
    currentSelector = { ...selector, profileId: 'changed' };
    await expectManagementTarget();
    currentSelector = selector;
    duringSelectorRead = () => { throw Object.assign(new Error('fixture connection lost'), { code: 'ECONNRESET' }); };
    await expectManagementTarget();
    duringSelectorRead = undefined;
    await expectManagementTarget('revoked');
    assert.equal(queueOpens, 1);
    assert.equal(readObservations.mock.callCount(), 0);
  });
