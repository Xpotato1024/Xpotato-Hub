import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import test from 'node:test';
import { certificate } from '../../scripts/distribution/runner/runner-fixture.mjs';
import { parseRunnerProviderReferences, runWindowsProviderObservation, writeRunnerProviderReferences } from './provider-observe-windows.mjs';

const refs = {
  schemaVersion: 1, url: 'https://127.0.0.1:4318',
  caFile: 'C:\\Fixture\\tls\\ca.pem', certFile: 'C:\\Fixture\\tls\\runner.pem', keyFile: 'C:\\Fixture\\tls\\runner.key',
};
const encode = value => Buffer.from(JSON.stringify(value));
const error = { message: 'Registered provider observation unavailable' };

test('Runner references accept only a bounded loopback endpoint and three distinct local file references', () => {
  assert.deepEqual(parseRunnerProviderReferences(encode(refs)), refs);
  for (const url of ['https://localhost:4318', 'https://127.0.0.1', 'https://127.0.0.1:65536',
    'https://127.0.0.1:4318/', 'https://127.0.0.1:4318?x', 'https://u@127.0.0.1:4318', 'http://127.0.0.1:4318']) {
    assert.equal(parseRunnerProviderReferences(encode({ ...refs, url })), null, url);
  }
  for (const keyFile of [refs.caFile.toUpperCase(), 'relative.key', '\\\\host\\share\\runner.key',
    'C:\\Fixture\\tls\\runner.key:stream', 'C:\\Fixture\\tls\\..\\runner.key',
    'C:\\Fixture\\tls\\NUL.key', 'C:\\Fixture\\tls\\runner.key ']) {
    assert.equal(parseRunnerProviderReferences(encode({ ...refs, keyFile })), null, keyFile);
  }
  assert.equal(parseRunnerProviderReferences(encode({ ...refs, certificateFingerprint: 'other' })), null);
  assert.equal(parseRunnerProviderReferences(Buffer.from(JSON.stringify(refs).replace('{', '{"\\u0075rl":0,'))), null);
});

test('unsupported selectors never consult Windows authority, and unavailable OS authority is redacted', async () => {
  let reads = 0;
  await assert.rejects(runWindowsProviderObservation('codex', { async readProfile() { reads++; } }), error);
  assert.equal(reads, 0);
  await assert.rejects(runWindowsProviderObservation('anthropic', {
    readProfile: async () => { throw new Error('private fixture data'); },
  }), error);
});

const openssl = process.env.HUB_PILOT_OPENSSL ?? (process.platform === 'win32'
  ? 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe' : '/usr/bin/openssl');
const ownerSid = 'S-1-5-21-10-20-30-1000';
const profile = { ownerSid, localAppData: 'C:\\Fixture\\profile\\Local', userProfile: 'C:\\Fixture\\profile',
  appData: 'C:\\Fixture\\profile\\Roaming', windowsDirectory: 'C:\\Windows' };
const applicationRoot = win32.join(profile.localAppData, 'Xpotato', 'hub');
const binding = { runnerId: 'runner-fixture', endpointId: 'fixture-endpoint', profileId: 'fixture-profile' };
const selector = { applicationRoot, expectedOwnerSid: ownerSid, binding };
const queuePath = 'C:\\Fixture\\queue\\hub.sqlite';
const queueId = '12345678-1234-4234-8234-123456789abc';

function snapshot(path, writableByEveryone = false, readableByEveryone = false) {
  const entries = [];
  for (let part = path; ; part = win32.dirname(part)) {
    const leaf = part === path;
    const aces = [{ type: 'allow', sid: ownerSid, flags: 0, mask: 0x1f01ff }];
    if (leaf && (writableByEveryone || readableByEveryone)) {
      aces.push({ type: 'allow', sid: 'S-1-1-0', flags: 0, mask: writableByEveryone ? 2 : 1 });
    }
    entries.unshift({ path: part, kind: leaf ? 'file' : 'directory', reparsePoint: false,
      ownerSid, daclProtected: true, daclCanonical: true, aces });
    if (part === win32.dirname(part)) break;
  }
  return { fixedLocalVolume: true, entries };
}

test('provisioning publishes only references after matching protected TLS files and active queue enrollment', {
  skip: !existsSync(openssl) && 'OpenSSL is required for in-memory synthetic TLS',
}, async () => {
  const tls = certificate(openssl, process.env);
  const other = certificate(openssl, process.env);
  const fingerprint = new X509Certificate(tls.cert).fingerprint256;
  const record = { ...binding, ownerSid, certificateFingerprint: fingerprint, queuePath, queueId, grantOwnerId: 'owner' };
  const deps = {
    readProfile: async () => profile,
    readSelector: async () => selector,
    readLaunch: async (current, pin) => {
      assert.deepEqual(current, selector);
      return pin === fingerprint ? record : null;
    },
    readArtifact: async (path, sid, unused, { payload }) => {
      assert.equal(sid, ownerSid);
      if (!payload) return snapshot(path);
      return { snapshot: snapshot(path), bytes: Buffer.from(path === refs.keyFile ? tls.key : tls.cert) };
    },
    registrationReader(current) {
      assert.equal(current.fingerprint, fingerprint);
      assert.equal(current.queueId, queueId);
      assert.equal(current.dbPath, queuePath);
      assert.equal(current.endpointId, binding.endpointId);
      assert.equal(current.profileId, binding.profileId);
      return () => ({ state: 'active' });
    },
  };
  const bytes = await writeRunnerProviderReferences(encode(refs), deps);
  assert.deepEqual(JSON.parse(bytes), refs);
  assert.doesNotMatch(bytes.toString(), /BEGIN|runner-fixture|S-1-5-21|fixture-endpoint/u);
  const altered = (fn) => async (...args) => fn(await deps.readArtifact(...args), args[0]);
  for (const changed of [
    { readSelector: async () => ({ ...selector, expectedOwnerSid: 'S-1-5-18' }) },
    { readLaunch: async () => null },
    { registrationReader: () => () => ({ state: 'revoked' }) },
    { readArtifact: altered((value, path) => path === queuePath ? snapshot(path, true) : value) },
    { readArtifact: altered((value, path) => path === refs.keyFile ? { ...value, snapshot: snapshot(path, false, true) } : value) },
    { readArtifact: altered((value, path) => path === refs.keyFile ? { ...value, bytes: Buffer.from(other.key) } : value) },
  ]) {
    await assert.rejects(writeRunnerProviderReferences(encode(refs), { ...deps, ...changed }), error);
  }

  if (process.platform === 'win32' && process.arch === 'x64') {
    const protectedDirectory = win32.join(applicationRoot, 'provider-authority');
    const path = win32.join(protectedDirectory, 'provider-runner.json');
    let artifactReads = 0;
    await assert.rejects(runWindowsProviderObservation('google-antigravity', {
      ...deps, async readArtifact() { artifactReads++; },
      readReferences: async () => ({ snapshot: snapshot(path, true), bytes: encode(refs) }),
    }), error);
    assert.equal(artifactReads, 0);

    for (const provider of ['google-antigravity', 'anthropic']) {
      let dispatched = false;
      const result = await runWindowsProviderObservation(provider, {
        ...deps,
        readReferences: async () => ({ snapshot: snapshot(path), bytes: encode(refs) }),
        inspectFile(path, kind, { windowsDirectory }) {
          assert.ok([profile.userProfile, profile.appData, profile.localAppData].includes(path));
          assert.equal(kind, 'isDirectory');
          assert.equal(windowsDirectory, profile.windowsDirectory);
          return { dev: 1n, ino: 2n };
        },
        async observe(config, selected, options) {
          dispatched = true;
          assert.equal(selected, provider);
          assert.equal(config.protectedDirectory, protectedDirectory);
          assert.equal(config.expectedIdentity.certificateFingerprint, fingerprint);
          assert.equal(config.queueId, queueId);
          assert.equal(config.runnerTls.url, refs.url);
          assert.equal(await config.readObservationAuthority(), true);
          assert.equal(typeof options.registrationReader, 'function');
          return { recorded: true };
        },
      });
      assert.equal(dispatched, true);
      assert.deepEqual(result, { recorded: true });
    }
  }
});
