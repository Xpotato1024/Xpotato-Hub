import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { createProviderBootstrap } from './provider-bootstrap.mjs';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { createProviderSetupRuntime } from './provider-setup-runtime.mjs';

const release = PROVIDER_RELEASE_CATALOG.find(({ provider }) => provider === 'codex');
const payload = Buffer.from('inert provider fixture');
const userDataDirectory = resolve('fixture-runner-user-data');
const approvedPath = resolve('fixture-approved', 'codex.exe');
const parent = join(userDataDirectory, 'provider-bootstrap', release.provider);
const destination = join(parent, release.version);
const managedPath = join(destination, 'codex.exe');
const registered = Object.freeze({
  endpointId: 'fixture-endpoint', runnerId: 'fixture-runner', certificateFingerprint: 'fixture-fingerprint',
  executionIdentity: 'fixture-user-sid', profileId: 'fixture-profile', installMode: 'user', userDataDirectory,
});

function fixture(options = {}) {
  const state = {
    registered, context: registered, approved: null, verified: true,
    setupGrant: true, consentGrant: false, account: 'account-verified',
    downloads: [], probes: [], publications: [],
  };
  const entries = new Map();
  let nextId = 0n;
  function put(path, bytes = null) {
    const entry = { bytes, ino: ++nextId };
    entries.set(path, entry);
    return entry;
  }
  put(userDataDirectory);
  put(approvedPath, payload);

  function fail(code) {
    throw Object.assign(new Error(code), { code });
  }

  function stat(entry) {
    if (!entry) fail('ENOENT');
    return {
      isDirectory: () => entry.bytes === null, isFile: () => entry.bytes !== null,
      size: BigInt(entry.bytes?.length ?? 0), nlink: 1, dev: 1, ino: entry.ino,
      mtimeNs: 1n, ctimeNs: 1n,
    };
  }

  const files = {
    async mkdir(path) {
      if (entries.has(path)) fail('EEXIST');
      put(path);
    },
    async mkdtemp(prefix) {
      const path = `${prefix}${nextId}`;
      put(path);
      return path;
    },
    async lstat(path, { bigint } = {}) {
      const metadata = stat(entries.get(path));
      return bigint ? metadata : { ...metadata, size: Number(metadata.size) };
    },
    async realpath(path) { return path; },
    async readdir(path) { return [...entries.keys()].filter((entry) => dirname(entry) === path).map((entry) => basename(entry)); },
    async open(path, flag) {
      if (flag === 'wx' && entries.has(path)) fail('EEXIST');
      const entry = flag === 'wx' ? put(path, Buffer.alloc(0)) : entries.get(path);
      if (!entry) fail('ENOENT');
      return {
        stat: (options) => files.lstat(path, options),
        async write(buffer, offset, count, position) {
          assert.equal(position, entry.bytes.length);
          entry.bytes = Buffer.concat([entry.bytes, buffer.subarray(offset, offset + count)]);
          return { bytesWritten: count };
        },
        async read(buffer, offset, count, position) {
          state.onRead?.(path);
          return { bytesRead: entry.bytes.copy(buffer, offset, position, Math.min(entry.bytes.length, position + count)) };
        },
        async sync() { entry.synced = true; },
        async close() {},
      };
    },
    async unlink(path) { if (!entries.delete(path)) fail('ENOENT'); },
    async rmdir(path) {
      assert.deepEqual(await files.readdir(path), []);
      if (!entries.delete(path)) fail('ENOENT');
    },
  };

  function runtime() {
    return createProviderSetupRuntime({
      readRegisteredIdentity: () => state.registered,
      readExecutionContext: () => state.context,
      evaluateGrant(scope) {
        assert.deepEqual(scope, { ...registered, provider: release.provider, version: release.version,
          digest: release.digest, operation: scope.operation });
        return scope.operation === 'provider-setup' ? state.setupGrant : state.consentGrant;
      },
      readApprovedExecutable: ({ identity }) => {
        assert.deepEqual(identity, registered);
        return state.approved;
      },
      verifyExistingExecutable: ({ executablePath, identity }) => {
        assert.equal(executablePath, approvedPath);
        assert.deepEqual(identity, registered);
        return state.verified;
      },
      probeAccount: ({ provider, identity, executablePath, signal }) => {
        assert.equal(provider, release.provider);
        assert.deepEqual(identity, registered);
        state.probes.push(executablePath);
        return typeof state.account === 'function' ? state.account(signal) : state.account;
      },
    }, {
      platform: 'win32', arch: 'x64', files, ...options,
      async fetch(url, init) {
        state.downloads.push(url);
        assert.equal(url, release.url);
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'manual');
        const body = state.download ? await state.download(init.signal) : payload;
        const response = new Response(body);
        Object.defineProperty(response, 'url', { value: url });
        return response;
      },
      inspectPath(path, type, { optional } = {}) {
        const entry = entries.get(path);
        if (!entry && optional) return null;
        const metadata = stat(entry);
        assert.ok(metadata[type]());
        return metadata;
      },
      publish(stage, final) {
        assert.equal(final, destination);
        assert.equal(dirname(stage), dirname(final));
        assert.ok(!entries.has(final));
        assert.ok(entries.has(join(parent, '.install-lock')));
        assert.ok(entries.get(join(stage, 'codex.exe')).synced);
        entries.set(final, entries.get(stage));
        entries.set(managedPath, entries.get(join(stage, 'codex.exe')));
        entries.delete(join(stage, 'codex.exe'));
        entries.delete(stage);
        state.publications.push(final);
      },
      createBootstrap(dependencies) {
        assert.equal(dependencies.catalog, PROVIDER_RELEASE_CATALOG);
        assert.equal(dependencies.userDataDirectory, userDataDirectory);
        // Exercise the real bootstrap transaction with inert bytes and the
        // real transport allowlist. The production catalog is never mutated.
        return createProviderBootstrap({ ...dependencies, catalog: [{ ...release, size: payload.length,
          digest: createHash(release.algorithm).update(payload).digest('hex') }] });
      },
    });
  }

  function assertClean() {
    assert.ok([...entries.keys()].every((path) => !/^(?:\.stage-|\.install-lock)/u.test(basename(path))));
  }

  return { state, entries, runtime, assertClean };
}

test('installs the exact planned release and reuses the published version across runtime instances', async () => {
  const { state, entries, runtime, assertClean } = fixture();
  state.consentGrant = true;
  const run = runtime();
  assert.deepEqual(run.plan('codex'), { state: 'setup-plan', provider: 'codex', version: release.version,
    platform: 'win32', arch: 'x64', installMode: 'user', origin: release.origin, size: release.size });
  assert.deepEqual(await run.setup('codex', { version: '9.9.9', executablePath: approvedPath,
    url: 'https://unapproved.invalid', state: 'auth-required' }), { state: 'account-verified', provider: 'codex', cli: 'installed' });
  assert.deepEqual(await runtime().setup('codex'), { state: 'account-verified', provider: 'codex', cli: 'reused' });
  assert.deepEqual(state.downloads, [release.url]);
  assert.deepEqual(state.publications, [destination]);
  assert.deepEqual(state.probes, [managedPath, managedPath]);
  assert.deepEqual(entries.get(managedPath).bytes, payload);
  assertClean();
});

test('interrupted or corrupt downloads leave no published version and can be retried', async () => {
  const { state, entries, runtime, assertClean } = fixture();
  state.download = () => { throw new Error('fixture interrupted'); };
  assert.equal((await runtime().setup('codex')).state, 'cli-unavailable');
  assertClean();
  state.download = () => Buffer.alloc(payload.length);
  assert.equal((await runtime().setup('codex')).state, 'cli-unavailable');
  assertClean();
  assert.equal(entries.has(destination), false);
  assert.deepEqual(state.probes, []);
  state.download = undefined;
  assert.equal((await runtime().setup('codex')).cli, 'installed');
  assertClean();
  entries.get(managedPath).bytes = Buffer.alloc(payload.length);
  assert.equal((await runtime().setup('codex')).state, 'cli-unavailable');
  assert.equal(state.downloads.length, 3);
  assertClean();
});

test('a revoked grant aborts a pending download and requires fresh approval on retry', async () => {
  const { state, entries, runtime, assertClean } = fixture();
  let cancelled = false;
  state.download = (signal) => new Promise((resolveDownload, reject) => {
    const deadline = setTimeout(() => resolveDownload(payload), 2000);
    signal.addEventListener('abort', () => {
      cancelled = true;
      clearTimeout(deadline);
      reject(signal.reason);
    }, { once: true });
    state.setupGrant = false;
  });
  assert.equal((await runtime().setup('codex')).state, 'setup-denied');
  assert.equal(cancelled, true);
  assert.equal(entries.has(destination), false);
  assert.deepEqual(state.probes, []);
  assertClean();
  assert.equal((await runtime().setup('codex')).state, 'setup-denied');
  state.setupGrant = true;
  state.download = undefined;
  assert.equal((await runtime().setup('codex')).cli, 'installed');
});

test('loss of the registered execution context during verification prevents the atomic publish', async () => {
  const { state, runtime, assertClean } = fixture();
  state.onRead = () => { state.context = { ...registered, executionIdentity: 'different-user' }; };
  assert.equal((await runtime().setup('codex')).state, 'setup-denied');
  assert.deepEqual(state.publications, []);
  assert.deepEqual(state.probes, []);
  assertClean();
});

test('unknown approval, mismatched user directory, unverified CLI and unsupported target never install', async () => {
  for (const [options, changes, expected] of [
    [{}, { setupGrant: undefined }, 'setup-denied'],
    [{}, { registered: null }, 'setup-denied'],
    [{}, { context: { ...registered, userDataDirectory: dirname(userDataDirectory) } }, 'setup-denied'],
    [{}, { approved: undefined }, 'cli-unavailable'],
    [{}, { approved: approvedPath, verified: undefined }, 'cli-unavailable'],
    [{ arch: 'arm64' }, {}, 'setup-denied'],
  ]) {
    const { state, runtime } = fixture(options);
    Object.assign(state, changes);
    assert.equal((await runtime().setup('codex')).state, expected);
    assert.deepEqual(state.downloads, []);
    assert.deepEqual(state.publications, []);
    assert.deepEqual(state.probes, []);
  }
});

test('a runtime created for one registration cannot apply the plan under another registration', async () => {
  const { state, runtime } = fixture();
  const run = runtime();
  assert.equal(run.plan('codex').state, 'setup-plan');
  state.registered = { ...registered, certificateFingerprint: 'rotated-fingerprint' };
  assert.equal((await run.setup('codex')).state, 'setup-denied');
  assert.deepEqual(state.downloads, []);
  assert.deepEqual(state.probes, []);
});

test('account checks only return account state and consent requires a separate current grant', async () => {
  const { state, runtime } = fixture();
  const run = runtime();
  state.approved = approvedPath;
  assert.equal((await run.setup('codex')).state, 'account-consent-required');
  assert.deepEqual(state.probes, []);
  assert.equal((await run.recommendAccountConsent('codex')).state, 'setup-denied');
  state.consentGrant = true;
  state.account = { state: 'account-verified', output: 'private fixture output' };
  assert.deepEqual(await run.setup('codex'), { state: 'account-unknown', provider: 'codex', cli: 'reused' });
  state.account = 'api-key-verified';
  assert.equal((await run.setup('codex')).state, 'account-unknown');
  state.account = 'auth-required';
  assert.equal((await run.setup('codex')).state, 'account-consent-required');
  assert.deepEqual(await run.recommendAccountConsent('codex'), { state: 'official-account-flow',
    provider: 'codex', cli: 'reused', flow: 'codex-chatgpt-device-code' });
  state.approved = null;
  assert.equal((await run.recommendAccountConsent('codex')).state, 'cli-required');
  assert.deepEqual(state.downloads, []);
  assert.deepEqual(state.publications, []);
});

test('revoking account consent aborts an in-flight status check without changing the installed CLI', async () => {
  const { state, runtime } = fixture();
  state.approved = approvedPath;
  state.consentGrant = true;
  let cancelled = false;
  state.account = (signal) => new Promise((resolveProbe, rejectProbe) => {
    const deadline = setTimeout(() => resolveProbe('account-verified'), 1500);
    signal.addEventListener('abort', () => {
      cancelled = true;
      clearTimeout(deadline);
      rejectProbe(signal.reason);
    }, { once: true });
    state.consentGrant = false;
  });
  assert.equal((await runtime().setup('codex')).state, 'setup-denied');
  assert.equal(cancelled, true);
  assert.deepEqual(state.probes, [approvedPath]);
  assert.deepEqual(state.downloads, []);
  assert.deepEqual(state.publications, []);
});
