import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, parse } from 'node:path';
import test from 'node:test';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { createProviderRegisteredContext } from './provider-registered-context.mjs';
import { createProviderSetupGrantLookup, projectProviderApprovals } from './provider-setup-grants.mjs';

test('projects only catalogue approvals and expires each operation independently', () => {
  const deadlines = {
    codex: { setup: 2000, account: 3000 },
    'google-antigravity': { setup: 3000, account: 2000 },
    anthropic: { setup: '3000' },
    unknown: { setup: 3000, account: 3000 },
  };
  assert.deepEqual(projectProviderApprovals(deadlines, 2000), {
    codex: { setup: false, account: true },
    'google-antigravity': { setup: true, account: false },
    anthropic: { setup: false, account: false },
  });
});

const root = parse(process.cwd()).root;
const protectedDirectory = join(root, 'synthetic-owner-directory');
const path = join(protectedDirectory, 'provider-setup-grants.json');
const execution = {
  executionIdentity: 'S-1-5-21-10-20-30-40', profileId: 'fixture-profile',
  installMode: 'user', userDataDirectory: join(root, 'synthetic-user-data'),
};
const identity = {
  runnerId: 'fixture-runner', endpointId: 'fixture-endpoint',
  certificateFingerprint: Array(32).fill('AB').join(':'), ...execution,
};
const [{ provider, version, digest }] = PROVIDER_RELEASE_CATALOG;
const scope = { ...identity, provider, version, digest, operation: 'provider-setup' };
const approval = { scope, state: 'active', grantedBy: 'fixture-owner', expiresAtMs: 2000 };
const document = (...grants) => JSON.stringify({ schemaVersion: 1, grants });

// Generated fixture for the synchronous filesystem boundary, including its
// file descriptor, path identity and Windows attribute probe. No disk writes.
function fixture(t) {
  const state = {
    bytes: Buffer.from(document(approval)), now: 1000, trusted: true, fileId: 3n,
    directoryId: 2n, stamp: 1n, links: 1n, regular: true, opens: 0, closes: 0,
  };
  const fileStat = () => ({
    ino: state.fileId, dev: 1n, size: BigInt(state.bytes.length), mtimeNs: state.stamp, ctimeNs: state.stamp,
    nlink: state.links, isFile: () => state.regular,
  });
  const originalLstat = fs.lstatSync;
  const originalRealpath = fs.realpathSync.native;
  t.mock.method(fs, 'lstatSync', (target, options) => {
    if (target === root || target === protectedDirectory) {
      return { ino: target === root ? 1n : state.directoryId, dev: 1n, isDirectory: () => true };
    }
    if (target === join(protectedDirectory, '.git')) return state.checkout ? {} : undefined;
    if (target === join(root, '.git')) return undefined;
    if (target === path && state.bytes) return fileStat();
    if (target === path) throw new Error('fixture file missing');
    return originalLstat(target, options);
  });
  t.mock.method(fs.realpathSync, 'native', (target, ...args) => {
    if (target === protectedDirectory) return target;
    if (target === path) return state.alias ?? target;
    return originalRealpath(target, ...args);
  });
  t.mock.method(fs, 'openSync', (target, flags) => {
    assert.equal(target, path);
    assert.equal(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC), 0);
    state.opens++;
    return 91;
  });
  t.mock.method(fs, 'fstatSync', (fd) => {
    assert.equal(fd, 91);
    return fileStat();
  });
  t.mock.method(fs, 'readSync', (fd, bytes, offset, length, position) => {
    assert.equal(fd, 91);
    const count = state.bytes.copy(bytes, offset, position, Math.min(position + length, state.bytes.length));
    if (count) state.afterRead?.();
    return count;
  });
  t.mock.method(fs, 'closeSync', fd => {
    assert.equal(fd, 91);
    state.closes++;
  });
  t.mock.method(childProcess, 'execFileSync', (_binary, _args, { env }) => {
    assert.ok([protectedDirectory, path].includes(env.HUB_RUNNER_INVENTORY_PATH));
    if (state.reparse) throw new Error('fixture reparse point');
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const options = { protectedDirectory, verifyOwnerDirectory: dir => {
    assert.equal(dir, protectedDirectory);
    return state.trusted;
  } };
  const clock = () => state.now;
  const create = (overrides = {}) => createProviderSetupGrantLookup({ ...options, ...overrides }, { clock });
  const lookup = create();
  assert.equal(typeof lookup, 'function');
  return { state, create, lookup, clock, publish: (...grants) => { state.bytes = Buffer.from(document(...grants)); } };
}

test('requires trusted launch configuration and checkout exclusion before opening a grant file', t => {
  const { state, create, lookup } = fixture(t);
  assert.equal(createProviderSetupGrantLookup(), null);
  for (const overrides of [
    { protectedDirectory: 'relative' }, { protectedDirectory: root }, { verifyOwnerDirectory: undefined },
    { verifyOwnerDirectory: () => false }, { verifyOwnerDirectory: () => 'true' },
    { verifyOwnerDirectory: () => Promise.resolve(true) },
    { verifyOwnerDirectory() { throw new Error('fixture ACL check unavailable'); } },
  ]) assert.equal(create(overrides), null);
  state.checkout = true;
  assert.equal(create(), null);
  assert.equal(lookup(scope), null);
  state.checkout = false;
  state.trusted = false;
  assert.equal(lookup(scope), null);
  assert.equal(state.opens, 0);
});

test('binds every scope field and evaluates setup and account consent separately', t => {
  const { lookup, clock, publish } = fixture(t);
  const registration = { runner: identity.runnerId, fingerprint: identity.certificateFingerprint, state: 'active' };
  const context = createProviderRegisteredContext({
    enabled: true, expectedIdentity: identity, startupStatus: registration, readRegistrationStatus: () => registration,
    readLocalExecution: () => execution, lookupGrant: lookup,
  }, { clock });
  const result = lookup(scope);
  assert.deepEqual(result, approval);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.scope));
  assert.equal(context.evaluateGrant(scope), true);
  const [otherRelease] = PROVIDER_RELEASE_CATALOG.filter(release => release.provider !== provider);
  const otherScope = { ...scope, provider: otherRelease.provider, version: otherRelease.version, digest: otherRelease.digest };
  const account = { ...scope, operation: 'provider-account-consent' };
  const differences = {
    runnerId: 'other-runner', endpointId: 'other-endpoint', certificateFingerprint: Array(32).fill('CD').join(':'),
    executionIdentity: 'S-1-5-21-10-20-30-41', profileId: 'other-profile', installMode: 'machine',
    userDataDirectory: join(root, 'other-data'), version: '0.0.1', digest: '0'.repeat(digest.length),
  };
  for (const [field, value] of Object.entries(differences)) assert.equal(lookup({ ...scope, [field]: value }), null, field);
  for (const request of [otherScope, account, { ...scope, argv: [] }, null]) assert.equal(lookup(request), null);
  publish({ ...approval, scope: account });
  assert.equal(context.evaluateGrant(account), true);
  assert.equal(context.evaluateGrant(scope), false);
  registration.state = 'revoked';
  assert.equal(context.evaluateGrant(account), false);
});

test('observes revocation, removal, replacement, expiry and loss of trust on the next lookup', t => {
  const { state, lookup, publish } = fixture(t);
  assert.deepEqual(lookup(scope), approval);
  state.fileId++;
  publish({ ...approval, state: 'revoked' });
  assert.equal(lookup(scope), null);
  publish();
  assert.equal(lookup(scope), null);
  state.bytes = null;
  assert.equal(lookup(scope), null);
  publish(approval);
  state.now = 1999;
  assert.deepEqual(lookup(scope), approval);
  for (const time of [2000, 2001, NaN, -1]) {
    state.now = time;
    assert.equal(lookup(scope), null);
  }
  state.now = 1000;
  state.trusted = false;
  assert.equal(lookup(scope), null);
  assert.equal(state.opens, state.closes);
});

test('rejects malformed snapshots, duplicate scopes or JSON keys, and stale releases', t => {
  const { state, lookup } = fixture(t);
  const malformed = [
    '{', '[]', '{"schemaVersion":2,"grants":[]}', document({ ...approval, state: 'pending' }),
    document({ ...approval, expiresAtMs: '2000' }), document({ ...approval, grantedBy: '' }),
    document(approval, { ...approval, unexpectedField: true }), document(approval, approval),
    document(approval, { ...approval, state: 'revoked', scope: Object.fromEntries(Object.entries(scope).reverse()) }),
    document(approval).replace('"schemaVersion":1', '"schemaVersion":0,"schema\\u0056ersion":1'),
    document(approval).replace('"state":"active"', '"state":"revoked","state":"active"'),
    document(approval).replace('"operation":', '"operation":"other","operation":'),
    document({ ...approval, scope: { ...scope, version: '0.0.1' } }),
    document({ ...approval, scope: { ...scope, digest: '0'.repeat(digest.length) } }),
    Buffer.from([0xff]), ' '.repeat(65537),
  ];
  for (const content of malformed) {
    state.bytes = Buffer.from(content);
    assert.equal(lookup(scope), null);
  }
});

test('rejects unsafe paths, directory replacement, and a file changed during a read', t => {
  const { state, lookup } = fixture(t);
  for (const change of [{ regular: false }, { links: 2n }, { alias: join(root, 'another-grant-file') },
    { directoryId: 30n }, ...(process.platform === 'win32' ? [{ reparse: true }] : [])]) {
    const [key, value] = Object.entries(change)[0];
    const previous = state[key];
    state[key] = value;
    assert.equal(lookup(scope), null, key);
    state[key] = previous;
  }
  for (const afterRead of [() => { state.stamp++; }, () => { state.fileId++; }, () => { state.trusted = false; }]) {
    state.afterRead = afterRead;
    assert.equal(lookup(scope), null);
  }
  assert.equal(state.opens, state.closes);
});
