import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, win32 } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createServer, loadLocalReviewOptions } from '../apps/local-hub/server.mjs';
import { createView } from '../apps/local-hub/tailnet-view.mjs';
import { hubAssets } from '../scripts/distribution/build.mjs';

const header = 'X-Hub-Provider-Startup';
const missing = 'owner-binding=unverified; provider-grants=unverified; observations=unavailable';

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

test('validated review settings are reported separately from provider verification', async t => {
  const env = process.env;
  process.env = {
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
    HUB_REVIEW_REGISTERED_FINGERPRINT: Array(32).fill('1A').join(':'),
    HUB_REVIEW_REGISTERED_REPO_ID: 'fixture-repo',
    HUB_REVIEW_REGISTERED_EXPECTED_BYTES: '10',
  };
  t.after(() => { process.env = env; });
  for (const requireRegistered of [false, true]) {
    const options = await loadLocalReviewOptions({ requireRegistered });
    const result = await request(createServer(undefined, options));
    assert.equal(result.status, 200);
    assert.equal(result.headers[header], `v1; runner-review=settings-validated; ${missing}`);
  }
  delete process.env.HUB_REVIEW_REGISTERED_RUNNER;
  await assert.rejects(loadLocalReviewOptions({ requireRegistered: true }), /登録 Runner/);
});

test('stock Windows shortcut reaches the protected selector check through the SEA launcher', { timeout: 5000 }, async t => {
  const [installer, launcher] = await Promise.all([
    readFile(new URL('../scripts/distribution/windows/hub.iss', import.meta.url), 'utf8'),
    readFile(new URL('../scripts/distribution/launcher.cjs', import.meta.url), 'utf8'),
  ]);
  const localAppData = 'C:\\Users\\Fixture\\AppData\\Local';
  const applicationRoot = win32.join(localAppData, 'Xpotato', 'hub');
  assert.ok(installer.includes('#define HubInstallDir "{localappdata}\\Xpotato\\hub"'));
  const shortcut = installer.match(/^Name: "\{group\}\\Xpotato Hub"; Filename: "([^"]+)"; Parameters: "--data ""([^"]+)"" --port (\d+)"/mu);
  assert.ok(shortcut);
  const [, filename, tasks, port] = shortcut;
  const executable = filename.replace('{app}', applicationRoot);
  const dataPath = tasks.replace('{localappdata}', localAppData);
  const sid = 'S-1-5-21-10-20-30-1000';
  const system = 'S-1-5-18';
  const leaf = win32.join(applicationRoot, 'provider-owner-binding.json');
  const selector = { schemaVersion: 1, runnerId: 'fixture-runner', endpointId: 'fixture-device', profileId: 'fixture-profile' };
  const assetNames = hubAssets.filter(name => name.includes('/provider-owner-binding') || name.includes('/provider-grant-directory'));
  assert.deepEqual(assetNames.sort(), [
    'apps/local-runner/provider-grant-directory-policy.mjs',
    'apps/local-runner/provider-grant-directory-reader.mjs',
    'apps/local-runner/provider-owner-binding-windows.mjs',
    'apps/local-runner/provider-owner-binding.mjs',
  ]);
  const env = process.env;
  process.env = { LOCALAPPDATA: 'D:\\Wrong-Profile', USERPROFILE: 'D:\\Wrong-Profile' };
  t.after(() => { process.env = env; });
  const realRequire = createRequire(import.meta.url);

  for (const [scenario, expected, expectedReads] of [
    ['protected selector', 'selector-validated', 2],
    ['other profile', 'unverified', 1],
    ['wrong SID', 'unverified', 2],
    ['missing binding', 'unverified', 2],
    ['unprotected binding', 'unverified', 2],
    ['unavailable profile', 'unverified', 1],
  ]) {
    const runtime = Object.assign(new EventEmitter(), { argv: [executable, executable, '--data', dataPath, '--port', port],
      execPath: executable, env: process.env });
    const ready = Promise.withResolvers();
    let server;
    let reads = 0;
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
        return Buffer.from(JSON.stringify({ fixedLocalVolume: true, entries: paths.map((path, index) => {
          const isLeaf = index === paths.length - 1;
          const owned = index >= paths.length - 2;
          const ownerSid = owned && scenario !== 'wrong SID' ? sid : system;
          return { path, kind: isLeaf ? 'file' : 'directory', ownerSid, reparsePoint: false,
            daclProtected: owned && scenario !== 'unprotected binding', daclCanonical: true,
            aces: [{ type: 'allow', sid: ownerSid, mask: 0x001f01ff, flags: 0 }],
            ...(isLeaf && { payload: Buffer.from(JSON.stringify(selector)).toString('base64') }) };
        }) }));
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
        assert.equal(result.headers[header], `v1; runner-review=not-configured; ${missing.replace('unverified', expected)}`, scenario);
        assert.doesNotMatch(result.body, /fixture-device|fixture-profile|導入済み|ログインが必要/u);
      }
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
