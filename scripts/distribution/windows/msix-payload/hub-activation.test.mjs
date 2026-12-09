import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { win32 } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { createInstalledHubStartup } from '../../../../apps/local-hub/registered-review-lifecycle.mjs';
import { PROVIDER_RELEASE_CATALOG } from '../../../../apps/local-runner/provider-release-catalog.mjs';

// The payload installs its adapter at the package root. Resolve those exact
// import paths against this source checkout for the synthetic tests.
const activationUrl = new URL('./hub-activation.mjs', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === activationUrl.href && specifier.startsWith('./apps/')) {
      return next(new URL('../../../../' + specifier.slice(2), activationUrl).href, context);
    }
    return next(specifier, context);
  },
});
const { parseMsixHubSettings, rollbackQueueIdentity, prepareMsixHub, msixHubFailureMessage } =
  await import(activationUrl.href).finally(() => hooks.deregister());

const profile = String.raw`C:\Fixture\AppData\Local\Xpotato`;
const applicationRoot = win32.join(profile, 'hub');
const dataPath = win32.join(profile, 'data', 'hub', 'tasks.json');
const dir = win32.join(applicationRoot, 'provider-authority');
const settingsPath = win32.join(dir, 'provider-hub.json');
const expectedOwnerSid = 'S-1-5-21-10-20-30-1000';
const binding = { runnerId: 'runner-fixture', endpointId: 'endpoint:fixture', profileId: 'profile-fixture' };
const selector = { applicationRoot, expectedOwnerSid, binding };
const settings = {
  schemaVersion: 1, webPort: 4317, registeredPort: 48443,
  serverKeyFile: win32.join(dir, 'server.key'), serverCertFile: win32.join(dir, 'server.crt'),
  queuePath: win32.join(dir, 'queue.sqlite'), runnerId: binding.runnerId, certificateFingerprint: 'AB:'.repeat(31) + 'AB',
};
const record = { ...binding, ownerSid: expectedOwnerSid, certificateFingerprint: settings.certificateFingerprint,
  queuePath: settings.queuePath, queueId: '12345678-1234-4234-8234-123456789abc', grantOwnerId: 'owner:fixture', schemaVersion: 1 };
const bytes = value => Buffer.from(JSON.stringify(value));

test('Hub settings accept exactly the v1 local server references and independent enrollment pins', () => {
  assert.deepEqual(parseMsixHubSettings(bytes(settings)), settings);
  assert.ok(Object.isFrozen(parseMsixHubSettings(bytes(settings))));
  const encoded = JSON.stringify(settings);
  for (const input of [
    Buffer.alloc(0), Buffer.alloc(4097), Buffer.from([0xff]), encoded, bytes([]),
    Buffer.from('\uFEFF' + encoded), Buffer.from(encoded.replace('{', '{"web\\u0050ort":5000,')),
    bytes({ ...settings, schemaVersion: 2 }), bytes({ ...settings, ownerKey: 'fixture' }),
    bytes({ ...settings, queueId: record.queueId }), bytes({ ...settings, host: '127.0.0.1' }),
    bytes({ ...settings, url: 'https://127.0.0.1:48443' }), bytes({ ...settings, webPort: 0 }),
    bytes({ ...settings, webPort: '4317' }), bytes({ ...settings, registeredPort: 65536 }),
    bytes({ ...settings, registeredPort: settings.webPort }), bytes({ ...settings, runnerId: '' }),
    bytes({ ...settings, certificateFingerprint: 'wrong' }),
    bytes({ ...settings, serverKeyFile: settings.serverCertFile.toLowerCase() }),
    bytes({ ...settings, queuePath: settings.serverCertFile }),
  ]) assert.equal(parseMsixHubSettings(input), null);
  for (const serverKeyFile of [
    String.raw`\\server\share\key`, String.raw`C:key`, 'C:/fixture/key', String.raw`C:\fixture\..\key`,
    String.raw`C:\fixture\key:stream`, String.raw`C:\fixture\NUL.key`, String.raw`C:\fixture.\key`,
    String.raw`C:\fixture\key `, 'https://example.invalid/key',
  ]) assert.equal(parseMsixHubSettings(bytes({ ...settings, serverKeyFile })), null, serverKeyFile);
});

test('queue preflight rejects aliases, WAL and each sidecar without opening SQLite', () => {
  const path = settings.queuePath;
  const stat = { isFile: () => true, dev: 7n, ino: 9n, nlink: 1n };
  let opened = 0;
  let closed = 0;
  const fs = {
    realpathSync: { native: () => path },
    lstatSync: target => target === path ? stat : undefined,
    openSync(target, mode) { assert.equal(target, path); assert.equal(mode, 'r'); return ++opened; },
    fstatSync: () => stat,
    readSync(_fd, header) {
      header.write('SQLite format 3\0', 0);
      header[18] = header[19] = 1;
      return header.length;
    },
    closeSync: () => closed++,
  };
  assert.equal(rollbackQueueIdentity(path, fs), '7:9');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    assert.equal(rollbackQueueIdentity(path, { ...fs, lstatSync: target => target === path + suffix ? stat : fs.lstatSync(target) }), null);
  }
  assert.equal(rollbackQueueIdentity(path, { ...fs, realpathSync: { native: () => path.toLowerCase() } }), null);
  assert.equal(opened, 1);
  assert.equal(rollbackQueueIdentity(path, { ...fs, fstatSync: () => ({ ...stat, nlink: 2n }) }), null);
  assert.equal(rollbackQueueIdentity(path, { ...fs, fstatSync: () => ({ ...stat, ino: 10n }) }), null);
  assert.equal(rollbackQueueIdentity(path, { ...fs, readSync(fd, header) {
    const length = fs.readSync(fd, header);
    header[19] = 2;
    return length;
  } }), null);
  assert.equal(opened, closed);
});

function snapshot(path, unsafe) {
  const aces = [{ type: 'allow', sid: expectedOwnerSid, mask: 0x001f01ff, flags: 0 }];
  const entries = [{ path, kind: 'file', ownerSid: expectedOwnerSid, reparsePoint: false,
    daclProtected: true, daclCanonical: true, aces: unsafe ? [...aces,
      { type: 'allow', sid: 'S-1-1-0', mask: 1, flags: 0 }] : aces }];
  for (let parent = win32.dirname(path); ; parent = win32.dirname(parent)) {
    entries.unshift({ ...entries.at(-1), path: parent, kind: 'directory', aces });
    if (parent === win32.dirname(parent)) break;
  }
  return { fixedLocalVolume: true, entries };
}

function fixture() {
  const state = { selector, settings, enrollment: 'active', record, id: record.queueId, fileId: '7:9', closed: 0, binds: [] };
  const deadline = Date.now() + 60_000;
  const key = Buffer.from('inert key reference fixture');
  const cert = Buffer.from('inert certificate reference fixture');
  const queue = {
    close() { state.closed++; },
    correctionQueueId: () => state.id,
    readWindowsProviderEnrollmentForDisplay(runner, fingerprint, selected) {
      assert.deepEqual([runner, fingerprint, selected], [binding.runnerId, settings.certificateFingerprint, binding]);
      return state.enrollment;
    },
    isWindowsProviderRegistered(identity, runner, target) {
      return identity.fingerprint === settings.certificateFingerprint && runner === target.runnerId && state.enrollment === 'active';
    },
  };
  const dependencies = {
    readSelector: async () => state.selector,
    async readArtifact(path, sid, options, { payload }) {
      assert.equal(sid, expectedOwnerSid);
      assert.equal(options, undefined);
      assert.ok([settingsPath, dataPath, settings.queuePath, settings.serverCertFile, settings.serverKeyFile].includes(path));
      if (path === state.missing) return null;
      const metadata = snapshot(path, path === state.unsafeKey);
      if (!payload) return metadata;
      return { snapshot: metadata, bytes: path === settingsPath ? bytes(state.settings) : path === settings.serverKeyFile ? key : cert };
    },
    async validateLedger(path) { assert.equal(path, dataPath); },
    async readLaunch(expected) {
      assert.deepEqual(expected, { ...selector, queuePath: settings.queuePath, fingerprint: settings.certificateFingerprint });
      return state.record;
    },
    readQueueIdentity(path) { assert.equal(path, settings.queuePath); return state.fileId; },
    openQueue(path, options) {
      assert.equal(path, settings.queuePath);
      assert.deepEqual(options, { readOnly: true, initialize: false });
      return queue;
    },
    verifyServerCertificate(candidate, runnerFingerprint) {
      assert.equal(candidate, cert);
      assert.equal(runnerFingerprint, settings.certificateFingerprint);
      return !state.invalidCertificate;
    },
    createTransport(opened, tls, options) {
      assert.equal(opened, queue);
      assert.deepEqual(tls, { key, cert });
      state.transport = options;
      return fakeServer();
    },
    readGrants: async () => ({ setup: deadline, account: deadline }),
    readApprovalOverview: async () => ({
      codex: { setup: deadline },
      'google-antigravity': { setup: deadline, account: deadline },
      anthropic: { setup: 1, account: deadline },
    }),
  };
  function fakeServer() {
    return Object.assign(new EventEmitter(), {
      listening: false,
      listen(options) {
        this.listening = true;
        state.binds.push(options);
        queueMicrotask(() => this.emit('listening'));
        return this;
      },
      close(callback) { this.listening = false; this.emit('close'); callback(); },
    });
  }
  function createStartup(activation) {
    return createInstalledHubStartup(new AbortController().signal, {
      createListener: activation.createListener,
      createWebServer(path, options) {
        assert.equal(path, dataPath);
        assert.equal(options.readOnly, true);
        assert.equal(options.codexLogin, undefined);
        assert.equal(options.verifyCodexOwner, undefined);
        assert.equal(typeof options.readRegisteredProviderTarget, 'function');
        return fakeServer();
      },
    });
  }
  return { state, dependencies, createStartup };
}

test('synthetic active enrollment starts the normal loopback Hub and scoped status/observation transport', async () => {
  const { state, dependencies, createStartup } = fixture();
  const activation = await prepareMsixHub(dependencies);
  const startup = createStartup(activation);
  try {
    const { bridge, lifetime } = await startup.start(activation, activation.settings);
    assert.deepEqual(state.binds, [
      { host: '127.0.0.1', port: 48443 }, { host: '127.0.0.1', port: 4317 },
    ]);
    assert.equal(bridge.startCodexLogin, undefined);
    assert.equal(state.transport.providerOnly, true);
    assert.equal(state.transport.codexLogin, undefined);
    const identity = { fingerprint: settings.certificateFingerprint, validTo: Date.now() + 60_000 };
    assert.equal(await state.transport.checkProviderRegistration(identity), true);
    await assert.rejects(state.transport.checkProviderRegistration({ ...identity, fingerprint: 'wrong' }), { status: 403 });
    const { provider, version, digest } = PROVIDER_RELEASE_CATALOG.find(entry => entry.provider === 'google-antigravity');
    const { ticket } = await state.transport.providerObservation(identity, { phase: 'begin', provider, ...binding, version, digest });
    await state.transport.providerObservation(identity, { phase: 'finish', provider, ticket, installation: 'installed', account: 'account-verified' });
    assert.deepEqual(await bridge.readRegisteredProviderTarget(), { target: binding, registration: 'active',
      approvals: {
        codex: { setup: true, account: false },
        'google-antigravity': { setup: true, account: true },
        anthropic: { setup: false, account: true },
      },
      observations: [{ ...binding, provider, installation: 'installed', account: 'account-verified' }] });
    state.enrollment = 'revoked';
    assert.equal(await state.transport.checkProviderRegistration(identity), false);
    assert.equal(await bridge.readRegisteredProviderTarget(), null);
    await startup.stop();
    await lifetime;
    assert.equal(state.closed, 1);
  } finally {
    if (!state.closed) await startup.stop();
  }
});

test('the installed Hub serves synthetic provider status and rejects task updates over HTTP', { timeout: 5_000 }, async () => {
  const { dependencies } = fixture();
  const activation = await prepareMsixHub(dependencies);
  const startup = createInstalledHubStartup(new AbortController().signal, { createListener: activation.createListener });
  try {
    const { server } = await startup.start({ ...activation, port: 0 }, activation.settings);
    const { port } = server.address();
    const host = `127.0.0.1:${port}`;
    // Feed the real HTTP parser using streams so the test needs no client socket.
    async function request(method, path, payload = '') {
      const incoming = new PassThrough();
      const outgoing = new PassThrough();
      const socket = Duplex.from({ readable: incoming, writable: outgoing });
      Object.assign(socket, { localPort: port, remoteAddress: '127.0.0.1', destroySoon: () => socket.end() });
      server.emit('connection', socket);
      incoming.write(`${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n${payload}`);
      const chunks = [];
      for await (const chunk of outgoing) chunks.push(chunk);
      socket.destroy();
      return Buffer.concat(chunks).toString('utf8');
    }
    const status = await request('GET', '/management', '\r\n');
    assert.match(status, /^HTTP\/1\.1 200 /u);
    assert.match(status, /Runner runner-fixture/u);

    // Invalid JSON detects entry into the writable route without risking a disk write.
    const mutation = await request('PUT', '/api/tasks',
      `Origin: http://${host}\r\nContent-Type: application/json\r\nContent-Length: 1\r\n\r\n{`);
    assert.match(mutation, /^HTTP\/1\.1 404 /u);
  } finally {
    await startup.stop();
  }
});

test('missing, mismatched or revoked authority yields a fixed diagnostic before either listen', async () => {
  for (const [change, diagnostic, opened = false] of [
    [{ selector: null }, 'OS-derived owner provisioning is unavailable.'],
    [{ missing: settingsPath }, 'Protected provider-hub.json is missing, unsafe, or invalid.'],
    [{ missing: dataPath }, 'The fixed Hub task ledger is missing, unsafe, or invalid.'],
    [{ record: null }, 'Protected launch authority does not match the configured Runner.'],
    [{ fileId: null }, 'The protected queue does not match an active enrollment or is unsafe to open.'],
    [{ id: 'wrong' }, 'The protected queue does not match an active enrollment or is unsafe to open.', true],
    [{ enrollment: 'expired' }, 'The protected queue does not match an active enrollment or is unsafe to open.', true],
    [{ unsafeKey: settings.serverKeyFile }, 'Protected loopback server TLS is missing, unsafe, or invalid.'],
    [{ invalidCertificate: true }, 'Protected loopback server TLS is missing, unsafe, or invalid.'],
  ]) {
    const { state, dependencies, createStartup } = fixture();
    Object.assign(state, change);
    let startup;
    try {
      await assert.rejects(async () => {
        const activation = await prepareMsixHub(dependencies);
        startup = createStartup(activation);
        await startup.start(activation, activation.settings);
      }, error => msixHubFailureMessage(error) === `HubBoot: ${diagnostic} No listeners started.`);
    } finally {
      await startup?.stop();
    }
    assert.deepEqual(state.binds, []);
    assert.equal(state.closed, Number(opened));
  }
});

test('the installed entry obtains activation without ambient argv or environment configuration', async () => {
  const source = await readFile(new URL('./hub-entry.mjs', import.meta.url), 'utf8');
  assert.match(source, /const installed = args\.length === 0;/u);
  assert.match(source, /installed \? prepareMsixHub\(\) : prepareFixture\(args\)/u);
  assert.doesNotMatch(await readFile(activationUrl, 'utf8'), /process\.(?:env|argv)/u);
});
