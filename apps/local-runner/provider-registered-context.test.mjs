import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createProviderSetupCoordinator } from '../codex-auth-preview/provider-setup-coordinator.mjs';
import { PROFILE, SCOPE } from './protocol.mjs';
import { createProviderRegisteredContext } from './provider-registered-context.mjs';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { openHub } from './storage.mjs';

const execution = Object.freeze({
  executionIdentity: 'S-1-5-21-100-200-300-1001', profileId: 'fixture-profile',
  installMode: 'user', userDataDirectory: resolve('fixture-user-data'),
});
const identity = Object.freeze({
  runnerId: 'fixture-runner', endpointId: 'fixture-endpoint',
  certificateFingerprint: Array(32).fill('AB').join(':'), ...execution,
});
const status = Object.freeze({
  runner: identity.runnerId, fingerprint: identity.certificateFingerprint, state: 'active', profile: PROFILE, scope: SCOPE,
});
const { provider, version, digest } = PROVIDER_RELEASE_CATALOG.find(release => release.provider === 'codex');
const scope = Object.freeze({ ...identity, provider, version, digest, operation: 'provider-setup' });

function fixture(overrides = {}) {
  const state = {
    status, execution, now: 1000, lookups: [], keys: [],
    grant: { scope, state: 'active', grantedBy: 'fixture-owner', expiresAtMs: 2000 },
  };
  const context = createProviderRegisteredContext({
    enabled: true, expectedIdentity: identity, startupStatus: status,
    readRegistrationStatus(key) { state.keys.push(key); return state.status; },
    readLocalExecution: () => state.execution,
    lookupGrant(request) { state.lookups.push(request); return state.grant; },
    ...overrides,
  }, { clock: () => state.now });
  return { context, state };
}

test('binds the real status shape, independently read execution, and the exact catalog grant', () => {
  const { context, state } = fixture();
  assert.deepEqual(context.readRegisteredIdentity(), identity);
  assert.deepEqual(context.readExecutionContext(), execution);
  assert.equal(context.evaluateGrant(scope), true);
  assert.deepEqual(state.keys, Array(2).fill({ runner: status.runner, fingerprint: status.fingerprint }));
  assert.deepEqual(state.lookups, [scope]);
  assert.ok(Object.isFrozen(state.lookups[0]));
  assert.ok(Object.isFrozen(context.readRegisteredIdentity()));
});

test('requires explicit enablement, the local binding and authenticated startup evidence', () => {
  for (const overrides of [
    { enabled: undefined }, { enabled: 'true' }, { expectedIdentity: undefined },
    { expectedIdentity: { ...identity, certificateFingerprint: 'fixture-certificate' } },
    { expectedIdentity: { ...identity, executionIdentity: 'display-name' } },
    { expectedIdentity: { ...identity, profileId: '' } },
    { expectedIdentity: { ...identity, endpointId: '' } },
    { expectedIdentity: { ...identity, installMode: 'machine' } },
    { expectedIdentity: { ...identity, userDataDirectory: 'relative' } },
    { startupStatus: undefined }, { startupStatus: Promise.resolve(status) },
    { startupStatus: { ...status, state: 'pending' } },
    { startupStatus: { ...status, runner: 'other-runner' } },
    { startupStatus: { ...status, fingerprint: Array(32).fill('CD').join(':') } },
    { readRegistrationStatus: undefined }, { readLocalExecution: undefined }, { lookupGrant: undefined },
  ]) {
    const { context, state } = fixture(overrides);
    assert.equal(context.readRegisteredIdentity(), null);
    assert.equal(context.readExecutionContext(), null);
    assert.equal(context.evaluateGrant(scope), false);
    assert.deepEqual(state.keys, []);
    assert.deepEqual(state.lookups, []);
  }
  assert.equal(createProviderRegisteredContext().evaluateGrant(scope), false);
});

test('denies unavailable registration or local identity on each read without looking up a grant', () => {
  const { context, state } = fixture();
  assert.equal(context.evaluateGrant(scope), true);
  for (const currentStatus of [
    null, { error: 'fixture read failed' }, { ...status, state: 'pending' },
    { ...status, state: 'revoked' }, { ...status, state: 'unknown' },
    { ...status, runner: 'other-runner' }, { ...status, fingerprint: Array(32).fill('CD').join(':') },
  ]) {
    state.status = currentStatus;
    assert.equal(context.readRegisteredIdentity(), null);
    assert.equal(context.evaluateGrant(scope), false);
  }
  state.status = status;
  for (const currentExecution of [null, Promise.resolve(execution),
    ...Object.keys(execution).map(field => ({ ...execution, [field]: 'changed' })),
  ]) {
    state.execution = currentExecution;
    assert.equal(context.readRegisteredIdentity(), null);
    assert.equal(context.evaluateGrant(scope), false);
  }
  assert.equal(state.lookups.length, 1);
  const failedRead = () => { throw new Error('fixture read failed'); };
  for (const overrides of [{ readRegistrationStatus: failedRead }, { readLocalExecution: failedRead },
    { lookupGrant: failedRead }]) {
    assert.equal(fixture(overrides).context.evaluateGrant(scope), false);
  }
});

test('requires a current active grant and exact scope for each operation', () => {
  const { context, state } = fixture();
  const accountScope = { ...scope, operation: 'provider-account-consent' };
  assert.equal(context.evaluateGrant(accountScope), false);
  state.grant = { ...state.grant, scope: accountScope };
  assert.equal(context.evaluateGrant(accountScope), true);
  assert.equal(context.evaluateGrant(scope), false);
  const lookupCount = state.lookups.length;
  for (const request of [null, { ...scope, argv: [] }, ...Object.keys(scope).map(field => ({ ...scope, [field]: '*' }))]) {
    assert.equal(context.evaluateGrant(request), false);
  }
  assert.equal(state.lookups.length, lookupCount);

  const currentGrant = { ...state.grant, scope };
  for (const grant of [
    null, true, Promise.resolve(currentGrant), { ...currentGrant, grantedBy: '' },
    ...['pending', 'revoked', 'unknown', undefined].map(state => ({ ...currentGrant, state })),
    ...[undefined, '2000', Infinity, 999, 1000].map(expiresAtMs => ({ ...currentGrant, expiresAtMs })),
    ...Object.keys(scope).map(field => ({ ...currentGrant, scope: { ...scope, [field]: '*' } })),
  ]) {
    state.grant = grant;
    assert.equal(context.evaluateGrant(scope), false);
  }
  state.grant = currentGrant;
  state.now = 1999;
  assert.equal(context.evaluateGrant(scope), true);
  state.now = 2000;
  assert.equal(context.evaluateGrant(scope), false);
  state.now = NaN;
  assert.equal(context.evaluateGrant(scope), false);
});

test('uses the storage status projection and denies at certificate expiry or after revocation', t => {
  for (const end of ['expiry', 'revocation']) {
    let now = 1000;
    const hub = openHub(':memory:', () => now);
    t.after(() => hub.close());
    const peer = { fingerprint: status.fingerprint, validFrom: 900, validTo: 1500 };
    hub.join(peer, hub.invite(status.runner).token);
    assert.equal(fixture({ startupStatus: hub.status(peer) }).context.readRegisteredIdentity(), null);
    hub.approve(status.runner, peer.fingerprint);
    assert.deepEqual(hub.status(peer), status);
    const { context } = fixture({ startupStatus: hub.status(peer), readRegistrationStatus: () => hub.status(peer) });
    assert.equal(context.evaluateGrant(scope), true);
    if (end === 'expiry') now = peer.validTo;
    else hub.revoke(status.runner);
    assert.equal(context.readRegisteredIdentity(), null);
    assert.equal(context.evaluateGrant(scope), false);
  }
});

test('coordinator accepts the fixture binding and blocks revoked grants before CLI activity', async () => {
  const { context, state } = fixture();
  const accesses = [];
  const coordinator = createProviderSetupCoordinator({
    ...context,
    readApprovedExecutable() { accesses.push('lookup'); return resolve('fixture-cli', 'codex.exe'); },
    verifyExistingExecutable() { accesses.push('verify'); return true; },
    probeAccount() { accesses.push('probe'); },
  }, {
    platform: 'win32', arch: 'x64',
    inspectPath: () => ({ dev: 1n, ino: 2n, size: 3n, mtimeNs: 4n, ctimeNs: 5n }),
    fetch() { accesses.push('fetch'); },
  });
  assert.equal((await coordinator.resolve(provider)).cli, 'installed');
  assert.deepEqual(accesses, ['lookup', 'verify']);
  accesses.length = 0;
  state.grant = { ...state.grant, state: 'revoked' };
  assert.equal(await coordinator.resolve(provider), undefined);
  assert.deepEqual(accesses, []);
  coordinator.close();
});
