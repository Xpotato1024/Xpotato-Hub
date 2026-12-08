import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Agent } from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename, delimiter, resolve, win32 } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { connect as tlsConnect } from 'node:tls';
import { runInNewContext } from 'node:vm';
import { createServer, loadLocalReviewOptions } from '../apps/local-hub/server.mjs';
import { createView } from '../apps/local-hub/tailnet-view.mjs';
import { createRegisteredReviewListener } from '../apps/local-hub/registered-review-listener.mjs';
import { openHub } from '../apps/local-runner/storage.mjs';
import { runnerRequest } from '../apps/local-runner/transport.mjs';
import { CORRECTION_PROFILE } from '../apps/local-runner/git-contract.mjs';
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

function selectorSnapshot(paths, binding, scenario) {
  return Buffer.from(JSON.stringify({ fixedLocalVolume: true, entries: paths.map((path, index) => {
    const isLeaf = index === paths.length - 1;
    const owned = index >= paths.length - 2;
    const ownerSid = owned && scenario !== 'wrong SID' ? sid : system;
    return { path, kind: isLeaf ? 'file' : 'directory', ownerSid, reparsePoint: false,
      daclProtected: owned && scenario !== 'unprotected binding', daclCanonical: true,
      aces: [{ type: 'allow', sid: ownerSid, mask: 0x001f01ff, flags: 0 }],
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

test('stock Windows shortcut reaches the protected selector check through the SEA launcher', { timeout: 5000 }, async t => {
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
    name === 'apps/local-runner/windows-file-access-mask.mjs');
  assert.deepEqual(assetNames.sort(), [
    'apps/local-runner/provider-grant-directory-policy.mjs',
    'apps/local-runner/provider-grant-directory-reader.mjs',
    'apps/local-runner/provider-owner-binding-windows.mjs',
    'apps/local-runner/provider-owner-binding.mjs',
    'apps/local-runner/windows-file-access-mask.mjs',
  ]);
  const env = process.env;
  t.after(() => { process.env = env; });
  const realRequire = createRequire(import.meta.url);

  for (const [scenario, expected, expectedReads] of [
    ['protected selector', 'selector-validated', 2],
    ['registered bridge', 'selector-validated', 2],
    ['other profile', 'unverified', 1],
    ['wrong SID', 'unverified', 2],
    ['missing binding', 'unverified', 2],
    ['unprotected binding', 'unverified', 2],
    ['unavailable profile', 'unverified', 1],
  ]) {
    const registered = scenario === 'registered bridge';
    process.env = registered ? registeredReviewEnv(Array(32).fill('1A').join(':')) : {};
    Object.assign(process.env, { LOCALAPPDATA: 'D:\\Wrong-Profile', USERPROFILE: 'D:\\Wrong-Profile' });
    const runtime = Object.assign(new EventEmitter(), { argv: [executable, executable, '--data', dataPath, '--port', port],
      execPath: executable, env: process.env });
    const ready = Promise.withResolvers();
    let server;
    let reads = 0;
    const readTarget = t.mock.fn(async () => ({ target: selector, registration: 'active' }));
    let requestedPaths;
    const windowsOptions = {
      async run(_executable, _args, input) {
        reads++;
        if (input === '') {
          if (scenario === 'unavailable profile') throw new Error('fixture profile unreadable');
          return Buffer.from(`${sid}\r\n${scenario === 'other profile' ? 'C:\\Other\\Local' : localAppData}\r\n`);
        }
        if (scenario === 'missing binding') throw new Error('fixture binding absent');
        const [expectedSid, ...paths] = Buffer.from(input.trim(), 'base64').toString().split('\n');
        requestedPaths = [expectedSid, paths.at(-1)];
        return selectorSnapshot(paths, selector, scenario);
      },
    };

    // Run the real launcher with synthetic SEA extraction and filesystem inputs.
    // The normal Hub constructs the real request handler. Only socket binding is simulated.
    const seaRequire = name => {
      if (name === 'node:sea') return { isSea: () => true, getAssetKeys: () => [] };
      if (name === 'node:fs') return { mkdtempSync: () => 'embedded-fixture', rmSync() {},
        realpathSync: path => path, statSync: () => ({ isFile: () => true }) };
      if (name === 'node:module') return { createRequire: () => entry => {
        if (entry === './storage/store.mjs') return { async loadData(path) { assert.equal(path, dataPath); } };
        if (entry === './registered-review-listener.mjs') return { createRegisteredReviewListener(path, options) {
          assert.equal(path, dataPath);
          assert.equal(options.providerRegistration.runner, selector.runnerId);
          const bridge = new EventEmitter();
          bridge.listen = address => {
            assert.deepEqual({ ...address }, { host: '127.0.0.1', port: 4319 });
            queueMicrotask(() => bridge.emit('listening'));
            return bridge;
          };
          bridge.address = () => ({ port: 4319 });
          return { server: bridge, port: 4319, readRegisteredProviderTarget: readTarget,
            closeQueue() {}, startReconciliation() {} };
        } };
        assert.equal(entry, './server.mjs');
        return { loadLocalReviewOptions: options => loadLocalReviewOptions(options, windowsOptions),
          createServer(path, options) {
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
          } };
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
        assert.equal(result.body.includes('端末 fixture-device'), registered && method === 'GET');
        assert.doesNotMatch(result.body, /導入済み|ログインが必要/u);
      }
      assert.equal(readTarget.mock.callCount(), registered ? 1 : 0);
      assert.equal((await request(server, { method: 'POST', url: '/api/provider-setup/codex/recheck' })).status, 405);
      assert.equal(reads, expectedReads, scenario);
      if (expectedReads === 2 && scenario !== 'missing binding') assert.deepEqual(requestedPaths, [sid, leaf]);
    } finally {
      runtime.emit('SIGINT');
      await exited;
    }
    assert.equal(runtime.exitCode, undefined);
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

// Resolve the executable before certificate generation with the fixture's empty PATH.
const openssl = findOpenSsl();

test('the existing registered review listener serves redacted provider status to the same active Runner',
  { skip: !openssl && 'OpenSSL is required for synthetic TLS', timeout: 15000 }, async t => {
    const tlsEnv = { ...fixtureEnvironment(process.env.TEMP), RANDFILE: '' };
    const tls = certificate(openssl, tlsEnv);
    const enrolled = certificate(openssl, tlsEnv);
    const another = certificate(openssl, tlsEnv);
    const cert = new X509Certificate(enrolled.cert);
    const fingerprint = cert.fingerprint256;
    const env = process.env;
    const tlsKey = 'C:\\Fixture\\tls.key';
    const tlsCert = 'C:\\Fixture\\tls.crt';
    process.env = { ...registeredReviewEnv(fingerprint), HUB_REVIEW_REGISTERED_PORT: '0',
      HUB_REVIEW_REGISTERED_TLS_KEY: tlsKey, HUB_REVIEW_REGISTERED_TLS_CERT: tlsCert };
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
    const dataPath = win32.join(localAppData, 'Xpotato', 'data', 'hub', 'tasks.json');
    const options = await loadLocalReviewOptions({ requireRegistered: true,
      installedLaunch: { executable: win32.join(applicationRoot, 'xpotato-hub.exe'), dataPath },
    }, { async run(_executable, _args, input) {
      if (!input) return Buffer.from(`${sid}\r\n${localAppData}\r\n`);
      const [expectedSid, ...paths] = Buffer.from(input.trim(), 'base64').toString().split('\n');
      assert.equal(expectedSid, sid);
      assert.equal(paths.at(-1), win32.join(applicationRoot, 'provider-owner-binding.json'));
      await duringSelectorRead?.();
      return selectorSnapshot(paths, currentSelector);
    } });
    assert.equal(typeof options.openRegisteredQueue, 'function');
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
      bridge = createRegisteredReviewListener(dataPath, { ...options, openRegisteredQueue() { queueOpens++; return queue; } });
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
    const expectManagementTarget = async (registration = null) => {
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
    queue.bindWindowsProviderTarget(selector.runnerId, fingerprint, selector.endpointId, selector.profileId);
    assert.deepEqual(await send(providerStatus), { registered: true });
    await expectManagementTarget('active');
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
