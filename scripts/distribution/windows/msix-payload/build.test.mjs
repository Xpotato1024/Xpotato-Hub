import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { composePayload, createManifest, payloadPaths, readSnapshot, verifyNodeExecutable, verifyStaticImports, verifyWorktreeFile } from './build.mjs';

const repo = realpathSync.native(fileURLToPath(new URL('../../../../', import.meta.url)));
const hub = ['apps/local-hub/server.mjs', 'apps/local-hub/storage/store.mjs', 'public/style.css'];
const runner = ['local-runner/cli.mjs', 'local-hub/server.mjs'];
const runnerProviderAssets = [
  'codex-auth-preview/provider-registered-launch.mjs',
  'codex-auth-preview/provider-setup-coordinator.mjs',
];
const installScript = new URL('./install-ci.ps1', import.meta.url);

test('runtime installer requires enabled built-in Administrator membership before signing or trust edits', () => {
  const script = readFileSync(installScript, 'utf8');
  assert.match(script, /\$identity = \[Security\.Principal\.WindowsIdentity\]::GetCurrent\(\)/u);
  assert.match(script, /\$principal = \[Security\.Principal\.WindowsPrincipal\]::new\(\$identity\)\s+\$role = \[Security\.Principal\.WindowsBuiltInRole\]::Administrator\s+\$isAdministrator = \$principal\.IsInRole\(\$role\)/u);
  assert.match(script, /if \(!\$isAdministrator\) \{\s+throw 'Expected an elevated CI caller\.'/u);
  const gate = script.indexOf("throw 'Expected an elevated CI caller.'");
  for (const operation of ['New-SelfSignedCertificate', '$store.Add($publicCert)']) {
    assert.ok(script.indexOf(operation) > gate, operation);
  }
  assert.match(script, /MSIX_RUNTIME_CALLER_ROLE principal_type=.*role_type=.*role=\$role role_value=\$\(\[int\]\$role\) enabled=\$isAdministrator/u);
  assert.doesNotMatch(script, /Write-(?:Host|Warning)[^\r\n]*\$sid\b/iu);
});

test('PowerShell parses the runtime installer without executing it', { skip: process.platform !== 'win32' }, () => {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $tokens = $errors = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile($env:HUB_MSIX_INSTALL_SCRIPT, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
  `], { env: { ...process.env, HUB_MSIX_INSTALL_SCRIPT: fileURLToPath(installScript) } });
});

function testWithVmModules(name, run) {
  test(name, { timeout: 15_000 }, t => {
    if (vm.SourceTextModule) return run(t);
    assert.ok(!process.execArgv.includes('--experimental-vm-modules'), 'Flagged child must support VM modules');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, [
      '--experimental-vm-modules', '--test', '--test-isolation=none', '--test-reporter=tap',
      `--test-name-pattern=^${RegExp.escape(name)}$`, fileURLToPath(import.meta.url),
    ], { cwd: repo, env, encoding: 'utf8', timeout: 12_000 });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
    assert.match(child.stdout, /^# tests 1$/mu);
    assert.match(child.stdout, /^# pass 1$/mu);
  });
}

test('layout uses exact asset paths, coalesces shared files, and rejects private roots and aliases', () => {
  assert.equal(payloadPaths(hub, runner).filter(path => path === hub[0]).length, 1);
  assert.throws(() => payloadPaths([...hub, 'runtime/data/tasks.json'], runner), /UNEXPECTED_PAYLOAD_PATH/u);
  assert.throws(() => payloadPaths([...hub, 'public/STYLE.css'], runner), /UNEXPECTED_PAYLOAD_PATH/u);
  assert.throws(() => payloadPaths([...hub, 'public/../runtime/settings.json'], runner), /INVALID_PAYLOAD_PATH/u);
  assert.throws(() => payloadPaths(hub, []), /MISSING_RUNTIME_ENTRY/u);
});

test('layout admits only the two exact provider modules from the Runner asset list', () => {
  const paths = payloadPaths(hub, [...runner, ...runnerProviderAssets]);
  assert.deepEqual(paths.filter(path => path.startsWith('apps/codex-auth-preview/')),
    runnerProviderAssets.map(path => 'apps/' + path));
  for (const path of [
    'codex-auth-preview/provider-registered-launch.test.mjs',
    'codex-auth-preview/provider-registered-launch.mjs/other.mjs',
    'codex-auth-preview/Provider-setup-coordinator.mjs',
  ]) {
    assert.throws(() => payloadPaths(hub, [...runner, path]), /UNEXPECTED_PAYLOAD_PATH/u);
  }
  assert.throws(() => payloadPaths([...hub, 'apps/' + runnerProviderAssets[0]], runner), /UNEXPECTED_PAYLOAD_PATH/u);
});

testWithVmModules('module fixture requires exact import targets under the layout', () => {
  const files = new Map([
    ['hub-entry.mjs', Buffer.from("import './apps/local-hub/server.mjs';")],
    [hub[0], Buffer.from("import 'node:http';")],
    ['public/management.mjs', Buffer.from("import '/project/ui/example.mjs';")],
    ['project-overview/ui/example.mjs', Buffer.from('export const example = 1;')],
  ]);
  verifyStaticImports(files);
  files.delete('project-overview/ui/example.mjs');
  assert.throws(() => verifyStaticImports(files), /MISSING_STATIC_IMPORT: public\/management.mjs/u);
  files.delete('public/management.mjs');
  files.delete(hub[0]);
  assert.throws(() => verifyStaticImports(files), /MISSING_STATIC_IMPORT: hub-entry.mjs/u);
});

test('changed and missing source paths fail validation without writing fixtures', () => {
  const committedPath = 'public/style.css';
  verifyWorktreeFile(repo, committedPath, readFileSync(join(repo, committedPath)));
  assert.throws(() => verifyWorktreeFile(repo, committedPath, Buffer.from('fixture bytes')), /WORKTREE_PAYLOAD_MISMATCH/u);
  assert.throws(() => verifyWorktreeFile(repo, 'public/absent-msix-fixture.mjs', Buffer.alloc(0)), /WORKTREE_PAYLOAD_MISMATCH/u);
});

test('manifest records only package-relative launch paths and deterministic hashes', () => {
  const files = new Map([['public/style.css', Buffer.from('fixture')], ['hub-entry.mjs', Buffer.alloc(0)]]);
  const manifest = createManifest('fixture-revision', files);
  assert.deepEqual(manifest.entrypoints, { hub: 'hub-entry.mjs', runner: 'apps/local-runner/cli.mjs' });
  assert.equal(manifest.executable, 'bin/node.exe');
  assert.deepEqual(Object.keys(manifest.files), ['hub-entry.mjs', 'public/style.css']);
  assert.equal(manifest.files['public/style.css'], createHash('sha256').update('fixture').digest('hex'));
});

test('runtime input requires its SHA-256 pin and Windows x64 executable headers', () => {
  const exe = Buffer.alloc(128);
  exe.write('MZ');
  exe.writeUInt32LE(64, 60);
  exe.writeUInt32LE(0x4550, 64);
  exe.writeUInt16LE(0x8664, 68);
  exe.writeUInt16LE(2, 86);
  exe.writeUInt16LE(0x20b, 88);
  const hash = () => createHash('sha256').update(exe).digest('hex');
  const pin = hash();
  verifyNodeExecutable(exe, pin);
  assert.throws(() => verifyNodeExecutable(exe, ''), /SHA256_PIN_REQUIRED/u);
  exe.writeUInt16LE(0x14c, 68);
  assert.throws(() => verifyNodeExecutable(exe, pin), /SHA256_MISMATCH/u);
  assert.throws(() => verifyNodeExecutable(exe, hash()), /X64_PE_REQUIRED/u);
});

testWithVmModules('composes real Hub static files and the existing Runner CLI from a committed revision', async () => {
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  assert.throws(() => readSnapshot(repo, revision, ['public/absent-msix-fixture.mjs'], false), /MISSING_OR_UNTRACKED/u);
  const files = await composePayload(repo, revision, false);
  const runnerProviderPaths = runnerProviderAssets.map(path => 'apps/' + path);
  assert.deepEqual([...files.keys()].filter(path => path.startsWith('apps/codex-auth-preview/')), runnerProviderPaths);
  for (const path of [
    ...hub, 'project-overview/index.html', 'project-overview/styles.css', 'apps/local-runner/cli.mjs', ...runnerProviderPaths,
  ]) {
    const original = execFileSync('git', ['show', `${revision}:${path}`], { cwd: repo });
    assert.deepEqual(files.get(path), original, path);
  }
  assert.ok(files.has('apps/local-hub/registered-review-lifecycle.mjs'));
  assert.ok(files.has('hub-activation.mjs'));
  assert.ok(!files.has('hub-activation.test.mjs'));
  assert.ok([...files.keys()].every(path => !path.startsWith('runtime/') && !path.endsWith('.cjs')));
});

testWithVmModules('MSIX Hub entry serves the read-only fixture and closes its loopback listener on shutdown', async t => {
  const entryUrl = new URL('./hub-entry.mjs', import.meta.url);
  // A virtual ledger below a regular file cannot be created or modified on disk.
  const dataPath = join(repo, 'package.json', 'msix-fixture.json');
  const at = '2026-01-01T00:00:00.000Z';
  const fixture = { schemaVersion: 1, revision: 1, seededAt: at, updatedAt: at, sourceNote: '',
    sourceThread: null, tasks: [], history: [] };
  const { readFile, realpath, stat } = fs;
  const ledgerReads = t.mock.method(fs, 'readFile', (path, ...args) => path === dataPath
    ? Promise.resolve(JSON.stringify(fixture)) : readFile(path, ...args));
  const createServer = http.createServer;
  let server;
  const webServers = t.mock.method(http, 'createServer', (...args) => {
    server = createServer(...args);
    let address = null;
    Object.defineProperty(server, 'listening', { get: () => address !== null });
    server.listen = options => {
      assert.deepEqual(options, { host: '127.0.0.1', port: 0 });
      address = { address: options.host, port: 54321 };
      queueMicrotask(() => server.emit('listening'));
      return server;
    };
    server.address = () => address;
    server.close = callback => {
      assert.ok(address);
      address = null;
      server.emit('close');
      callback();
    };
    return server;
  });
  const env = process.env;
  const ownerKey = '1a'.repeat(32);
  process.env = { ...env, HUB_REVIEW_REGISTERED_PORT: 'invalid', HUB_LOCAL_REVIEW_REPOSITORY: 'fixture/repo',
    HUB_CODEX_LOGIN_OWNER_KEY: ownerKey, HUB_RUNNER_SCHEDULE_DB: dataPath, HUB_RUNNER_PILOT_SNAPSHOT: dataPath };
  syncBuiltinESMExports();
  const runtime = Object.assign(new EventEmitter(), { platform: process.platform,
    argv: [process.execPath, fileURLToPath(entryUrl), '--data', dataPath, '--port', '0'], env: process.env });
  const ready = Promise.withResolvers();
  const context = vm.createContext({ process: runtime, URL, AbortController, console: {
    log(message) { ready.resolve(message); },
    error(message) { ready.reject(new Error(message)); },
  } });
  let evaluation;
  try {
    const entry = new vm.SourceTextModule(readFileSync(entryUrl, 'utf8'), {
      context, initializeImportMeta(meta) { meta.url = entryUrl.href; },
    });
    await entry.link(async specifier => {
      const source = specifier === 'node:fs/promises' ? {
        realpath: path => path === dataPath ? Promise.resolve(path) : realpath(path),
        stat: path => path === dataPath ? Promise.resolve({ isFile: () => true }) : stat(path),
      } : specifier === './hub-activation.mjs' ? {
        prepareMsixHub: () => assert.fail('Fixture entered installed activation'),
        msixHubFailureMessage: () => assert.fail('Fixture used installed diagnostics'),
      } : await import(specifier.startsWith('./apps/') ? new URL('../../../../' + specifier.slice(2), entryUrl) : specifier);
      return new vm.SyntheticModule(Object.keys(source), function () {
        for (const name of Object.keys(source)) this.setExport(name, source[name]);
      }, { context });
    });
    evaluation = entry.evaluate();
    const message = await Promise.race([ready.promise, evaluation.then(() => assert.fail('Hub exited before listening'))]);
    assert.ok(entry.moduleRequests.some(({ specifier }) => specifier === './apps/local-hub/registered-review-lifecycle.mjs'));
    assert.equal(webServers.mock.callCount(), 1);
    const { address, port } = server.address();
    assert.equal(address, '127.0.0.1');
    assert.ok(port > 0);
    const host = `${address}:${port}`;
    const origin = `http://${host}`;
    assert.equal(message, `Xpotato Hub: ${origin}/project/`);
    // Exercise the real request handler without opening a client socket.
    const request = async (url, method = 'GET') => {
      const result = { headers: {} };
      const headers = { host, origin, 'content-type': 'application/json', authorization: `Bearer ${ownerKey}` };
      await server.listeners('request')[0]({ url, method, socket: { localPort: port, remoteAddress: address },
        headers, headersDistinct: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value]])),
        async *[Symbol.asyncIterator]() { yield Buffer.from('{}'); },
      }, {
        setHeader(name, value) { result.headers[name] = value; },
        writeHead(status, headers) { result.status = status; Object.assign(result.headers, headers); },
        end(body) { result.body = body; },
      });
      return result;
    };
    assert.equal((await request('/project/')).status, 200);
    const tasks = await request('/api/tasks');
    assert.equal(tasks.status, 200);
    assert.equal(tasks.headers['X-Hub-Local-Review-Repo'], undefined);
    assert.deepEqual(JSON.parse(tasks.body), fixture);
    const management = await request('/management');
    assert.equal(management.status, 200);
    assert.equal(management.headers['X-Hub-Provider-Startup'], undefined);
    assert.doesNotMatch(management.body, /management-codex-login/u);
    for (const path of ['/api/local/runner-management', '/api/local/schedules']) {
      const result = await request(path);
      assert.equal(result.status, 200, path);
      assert.equal(JSON.parse(result.body).status, 'not-configured', path);
    }
    for (const [method, path] of [['GET', '/api/local/provider-login/codex/status'],
      ['POST', '/api/local/provider-login/codex/status'], ['PUT', '/api/tasks'],
      ['POST', '/api/execution'], ['PATCH', '/api/local/schedules']]) {
      assert.equal((await request(path, method)).status, 404, path);
    }
    assert.equal(ledgerReads.mock.calls.filter(({ arguments: [path] }) => path === dataPath).length, 2);
    runtime.emit('SIGTERM');
    await evaluation;
    assert.equal(runtime.exitCode, undefined);
    assert.equal(runtime.listenerCount('SIGINT') + runtime.listenerCount('SIGTERM'), 0);
    assert.equal(server.listening, false);
    assert.equal(server.address(), null);
  } finally {
    runtime.emit('SIGTERM');
    try {
      await evaluation;
    } finally {
      process.env = env;
      ledgerReads.mock.restore();
      webServers.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

testWithVmModules('MSIX Hub entry validates the provisioned authority bytes against independent fixture pins', async () => {
  const entryUrl = new URL('./hub-entry.mjs', import.meta.url);
  const source = readFileSync(entryUrl, 'utf8');
  const parser = await import('../../../../apps/local-hub/provider-launch-record.mjs');
  const sid = 'S-1-5-21-10-20-30-1000';
  const queuePath = String.raw`C:\Fixture\fixture-queue.sqlite`;
  const record = {
    schemaVersion: 1, runnerId: 'runner-fixture', endpointId: 'endpoint:fixture', profileId: 'profile-fixture',
    ownerSid: sid, certificateFingerprint: Array(32).fill('AB').join(':'), queuePath,
    queueId: '12345678-1234-4234-8234-123456789abc', grantOwnerId: 'owner:fixture',
  };
  const encode = value => Buffer.from(JSON.stringify(value)).toString('hex');
  for (const [payload, extras, exitCode] of [
    [encode(record), [], undefined],
    [encode({ ...record, queuePath: String.raw`C:\Fixture\other.sqlite` }), [], 18],
    [encode({ ...record, ownerSid: 'S-1-5-18' }), [], 18],
    [encode({ ...record, grantOwnerId: 'owner:other' }), [], 18],
    [encode({ ...record, provider: 'anthropic' }), [], 18],
    [encode(record) + 'zz', [], 18],
    [encode(record), ['google-antigravity'], 18],
  ]) {
    const runtime = { argv: ['', '', '--verify-authority-fixture', sid, queuePath, payload, ...extras] };
    const context = vm.createContext({ process: runtime, Buffer });
    const entry = new vm.SourceTextModule(source, { context });
    await entry.link(async specifier => {
      const rejectCall = () => assert.fail(`Unexpected call to ${specifier}`);
      const exports = specifier.endsWith('/provider-launch-record.mjs') ? parser :
        specifier.startsWith('node:') ? await import(specifier) : {
          loadData: rejectCall, createInstalledHubStartup: rejectCall,
          prepareMsixHub: rejectCall, msixHubFailureMessage: rejectCall,
        };
      return new vm.SyntheticModule(Object.keys(exports), function () {
        for (const name of Object.keys(exports)) this.setExport(name, exports[name]);
      }, { context });
    });
    await entry.evaluate();
    assert.equal(runtime.exitCode, exitCode);
  }
});

testWithVmModules('zero arguments use only installed startup and errors have a fixed no-bind diagnostic', async () => {
  const entryUrl = new URL('./hub-entry.mjs', import.meta.url);
  const source = readFileSync(entryUrl, 'utf8');
  for (const args of [[], ['--installed'], ['--data']]) {
    const installed = args.length === 0;
    const runtime = Object.assign(new EventEmitter(), { argv: ['', '', ...args], platform: 'win32',
      env: { LOCALAPPDATA: 'ignored', HUB_REVIEW_REGISTERED_PORT: '12345' } });
    const messages = [];
    const context = vm.createContext({ process: runtime, URL, AbortController, console: { error: message => messages.push(message) } });
    const entry = new vm.SourceTextModule(source, { context });
    const expectedError = new Error('Details that must not reach stderr');
    await entry.link(async specifier => {
      const unexpected = () => assert.fail(`Unexpected call to ${specifier}`);
      const exports = specifier.startsWith('node:') ? await import(specifier) : {
        createInstalledHubStartup: unexpected, parseProviderLaunchRecord: unexpected, loadData: unexpected,
        prepareMsixHub(...params) {
          assert.ok(installed);
          assert.deepEqual(params, []);
          throw expectedError;
        },
        msixHubFailureMessage(error) {
          assert.ok(installed);
          assert.equal(error, expectedError);
          return 'HubBoot: Provisioning fixture. No listeners started.';
        },
      };
      return new vm.SyntheticModule(Object.keys(exports), function () {
        for (const name of Object.keys(exports)) this.setExport(name, exports[name]);
      }, { context });
    });
    await entry.evaluate();
    assert.equal(runtime.exitCode, 1);
    assert.equal(runtime.listenerCount('SIGINT') + runtime.listenerCount('SIGTERM'), 0);
    assert.deepEqual(messages, [installed ? 'HubBoot: Provisioning fixture. No listeners started.' :
      'Hub startup failed. Use --data <existing absolute JSON outside the package> [--port <0 or 1024-65535>].']);
  }
});
