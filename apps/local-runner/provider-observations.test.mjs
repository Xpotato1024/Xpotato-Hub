import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createProviderObservationStore, PROVIDER_OBSERVATION_MAX_AGE_MS } from './provider-observations.mjs';
import { createProviderRegisteredContext } from './provider-registered-context.mjs';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';

const execution = {
  executionIdentity: 'S-1-5-21-100-200-300-1001', profileId: 'fixture-profile',
  installMode: 'user', userDataDirectory: resolve('fixture-user-data'),
};
const identity = {
  runnerId: 'fixture-runner', endpointId: 'fixture-endpoint',
  certificateFingerprint: Array(32).fill('AB').join(':'), ...execution,
};
const registration = { runner: identity.runnerId, fingerprint: identity.certificateFingerprint, state: 'active' };
const { provider, version, digest } = PROVIDER_RELEASE_CATALOG.find(release => release.provider === 'codex');
const publicTarget = { runnerId: identity.runnerId, endpointId: identity.endpointId, profileId: identity.profileId };
const registeredTarget = { ...publicTarget, certificateFingerprint: identity.certificateFingerprint };
const target = { ...publicTarget, provider };
const setup = 'provider-setup';
const account = 'provider-account-consent';

function observation(operation = setup, state = 'installed', time = {}) {
  return { id: 'recheck-1', scope: { ...identity, provider, version, digest, operation },
    state, issuedAtMs: 100, expiresAtMs: 200, ...time };
}

function fixture() {
  const live = { registration, execution, now: 100, grants: new Set([setup, account]), grantUntil: 170,
    revoked: new Set() };
  const clock = () => live.now;
  const context = createProviderRegisteredContext({
    enabled: true, expectedIdentity: identity, startupStatus: registration,
    readRegistrationStatus: () => live.registration,
    readLocalExecution: () => live.execution,
    lookupGrant(scope) {
      if (live.grants.has(scope.operation) && !live.revoked.has(`${scope.provider}:${scope.operation}`)) {
        return { scope, state: 'active', grantedBy: 'fixture-owner', expiresAtMs: live.grantUntil };
      }
    },
  }, { clock });
  const store = createProviderObservationStore(context, { clock });
  return {
    live, ...store, readSnapshot: store.read,
    read: ({ provider, ...target }) => store.read(target).find(result => result.provider === provider) ?? null,
  };
}

test('the registered reader projects existing observations across all pinned releases and rechecks operation grants', async () => {
  const { createRegisteredReader, record, live } = fixture();
  let registrationReads = 0;
  const reader = createRegisteredReader(async () => {
    registrationReads++;
    return registeredTarget;
  });
  const { providerStateTarget, readProviderObservations } = reader;
  assert.deepEqual(Object.keys(reader).sort(), ['providerStateTarget', 'readProviderObservations']);
  assert.deepEqual(providerStateTarget, publicTarget);
  assert.ok(Object.isFrozen(providerStateTarget));
  for (const changed of [null, { ...publicTarget, runnerId: 'other-runner' },
    { ...publicTarget, endpointId: 'other-endpoint' }, { ...publicTarget, profileId: 'other-profile' }, registeredTarget]) {
    assert.deepEqual(await readProviderObservations(changed), []);
  }
  assert.equal(registrationReads, 0);
  assert.deepEqual(await readProviderObservations(providerStateTarget), []);
  live.grantUntil = 300;
  const accountStates = { codex: 'account-verified', 'google-antigravity': 'auth-required', anthropic: 'auth-rejected' };
  const expected = PROVIDER_RELEASE_CATALOG.map(({ provider, version, digest }) => {
    const scope = { ...identity, provider, version, digest };
    assert.equal(record({ ...observation(), scope: { ...scope, operation: setup } }), true);
    assert.equal(record({ ...observation(account, accountStates[provider], { expiresAtMs: 130 }),
      scope: { ...scope, operation: account } }), true);
    return { ...publicTarget, provider, version, installation: 'installed', installationObservedAtMs: 100,
      account: accountStates[provider], accountObservedAtMs: 100 };
  });
  assert.equal(expected.length, 3);
  assert.deepEqual(await readProviderObservations(providerStateTarget), expected);
  assert.equal(registrationReads, 2);

  const withoutAccount = ({ accountObservedAtMs, ...result }) => {
    assert.equal(accountObservedAtMs, 100);
    return { ...result, account: 'unknown' };
  };
  for (const release of PROVIDER_RELEASE_CATALOG) {
    live.revoked.add(`${release.provider}:${account}`);
    assert.deepEqual(await readProviderObservations(providerStateTarget), expected.map(result =>
      result.provider === release.provider ? withoutAccount(result) : result));
    live.revoked.add(`${release.provider}:${setup}`);
    assert.deepEqual(await readProviderObservations(providerStateTarget), expected.filter(result =>
      result.provider !== release.provider));
    live.revoked.clear();
  }

  live.now = 130;
  assert.deepEqual(await readProviderObservations(providerStateTarget), expected.map(withoutAccount));
  live.now = 200;
  assert.deepEqual(await readProviderObservations(providerStateTarget), []);
});

test('the registered reader fails closed on owner selection, registration, or same-user execution changes', async () => {
  const { createRegisteredReader, record, live } = fixture();
  live.execution = null;
  assert.equal(createRegisteredReader(async () => registeredTarget), null);
  live.execution = execution;
  let selected = registeredTarget;
  const { readProviderObservations } = createRegisteredReader(async () => {
    if (selected instanceof Error) throw selected;
    return selected;
  });
  assert.equal(record(observation()), true);
  assert.equal((await readProviderObservations(publicTarget)).length, 1);
  for (const changed of [null, new Error('fixture selection unavailable'),
    { ...registeredTarget, profileId: 'other-profile' },
    { ...registeredTarget, certificateFingerprint: Array(32).fill('BC').join(':') }]) {
    selected = changed;
    assert.deepEqual(await readProviderObservations(publicTarget), []);
  }
  selected = registeredTarget;
  for (const snapshot of [
    { execution: { ...execution, executionIdentity: 'S-1-5-21-100-200-300-1002' } },
    { execution: { ...execution, userDataDirectory: resolve('other-user-data') } },
    { registration: { ...registration, state: 'revoked' } },
  ]) {
    // Change the live authority while the asynchronous selection check is pending.
    const reading = readProviderObservations(publicTarget);
    Object.assign(live, snapshot);
    assert.deepEqual(await reading, []);
    Object.assign(live, { execution, registration });
  }
});

test('matches a live registered target and returns only approved, normalized evidence', () => {
  const { record, read, live } = fixture();
  assert.equal(read(target), null);
  assert.equal(record(observation()), true);
  assert.deepEqual(read(target), {
    ...target, version, installation: 'installed', installationObservedAtMs: 100, account: 'unknown',
  });
  live.now = 110;
  assert.equal(record(observation(account, 'account-verified', { issuedAtMs: 110 })), true);
  assert.deepEqual(read(target), {
    ...target, version, installation: 'installed', installationObservedAtMs: 100,
    account: 'account-verified', accountObservedAtMs: 110,
  });
  for (const changed of [
    { runnerId: 'other-runner' }, { endpointId: 'other-endpoint' }, { profileId: 'other-profile' },
    { provider: 'anthropic' }, { executionIdentity: identity.executionIdentity },
  ]) assert.equal(read({ ...target, ...changed }), null);
});

test('rechecks account approval independently and hides all evidence on setup or registration loss', () => {
  const { record, read, live } = fixture();
  assert.equal(record(observation()), true);
  assert.equal(record(observation(account, 'auth-required')), true);
  assert.equal(read(target).account, 'auth-required');
  live.grants.delete(account);
  assert.equal(read(target).account, 'unknown');
  assert.equal(record(observation(account, 'account-verified')), false);
  live.execution = { ...execution, executionIdentity: 'S-1-5-21-100-200-300-1002' };
  assert.equal(read(target), null);
  assert.equal(record(observation(setup, 'missing', { id: 'other-user' })), false);
  live.execution = execution;
  live.registration = { ...registration, fingerprint: Array(32).fill('BC').join(':') };
  assert.equal(read(target), null);
  live.registration = { ...registration, state: 'revoked' };
  assert.equal(read(target), null);
  live.registration = registration;
  live.now = 170;
  assert.equal(read(target), null);
  live.now = 120;
  live.grants.clear();
  assert.equal(read(target), null);
  assert.equal(record(observation()), false);
});

test('keeps missing distinct from unknown and does not pair account evidence with missing CLI', () => {
  const { record, read, live } = fixture();
  assert.equal(record(observation(account, 'account-verified')), true);
  assert.equal(read(target), null);
  assert.equal(record(observation(setup, 'missing', { expiresAtMs: 140 })), true);
  assert.equal(read(target).installation, 'missing');
  assert.equal(read(target).account, 'unknown');
  live.now = 140;
  assert.equal(read(target), null);
  assert.equal(record(observation(setup, 'installed', { id: 'recheck-2', issuedAtMs: 140 })), true);
  assert.equal(read(target).account, 'unknown');
});

test('expires account evidence independently and accumulates other providers in separate slots', () => {
  const { record, read, readSnapshot, live } = fixture();
  const other = PROVIDER_RELEASE_CATALOG.find(release => release.provider === 'anthropic');
  const otherTarget = { ...target, provider: other.provider };
  const missing = observation(setup, 'missing');
  assert.equal(record({ ...missing, scope: {
    ...missing.scope, provider: other.provider, version: other.version, digest: other.digest,
  } }), true);
  assert.equal(record(observation()), true);
  assert.equal(record(observation(account, 'auth-rejected', { expiresAtMs: 120 })), true);
  assert.equal(read(target).account, 'auth-rejected');
  live.now = 120;
  const { runnerId, endpointId, profileId } = target;
  assert.deepEqual(readSnapshot({ runnerId, endpointId, profileId }), [
    { ...target, version, installation: 'installed', installationObservedAtMs: 100, account: 'unknown' },
    { ...otherTarget, version: other.version, installation: 'missing', installationObservedAtMs: 100, account: 'unknown' },
  ]);
});

test('an exact replay is harmless, including after a newer recheck', () => {
  const { record, read, live } = fixture();
  const first = observation();
  assert.equal(record(first), true);
  assert.equal(record(observation(account, 'account-verified')), true);
  assert.equal(record({ ...first, scope: { ...first.scope } }), true);
  assert.equal(record(observation(account, 'account-verified')), true);
  assert.equal(read(target).account, 'account-verified');
  live.now = 110;
  const next = { id: 'recheck-2', issuedAtMs: 110, expiresAtMs: 150 };
  assert.equal(record(observation(setup, 'installed', next)), true);
  assert.equal(read(target).installation, 'installed');
  assert.equal(read(target).account, 'unknown');
  assert.equal(record(observation(account, 'account-verified', { ...next, id: 'other-check' })), true);
  assert.equal(read(target).account, 'unknown');
  assert.equal(record(observation(account, 'auth-required', next)), true);
  assert.equal(record(first), true);
  assert.equal(record(observation(account, 'account-verified')), true);
  assert.equal(read(target).account, 'auth-required');
  live.now = 150;
  assert.equal(read(target), null);
});

test('the same observation ID with conflicting data invalidates only its affected result', () => {
  const { record, read } = fixture();
  assert.equal(record(observation()), true);
  assert.equal(record(observation(account, 'account-verified')), true);
  assert.equal(record(observation(account, 'auth-required')), false);
  assert.equal(record(observation(account, 'account-verified')), false);
  assert.equal(read(target).installation, 'installed');
  assert.equal(read(target).account, 'unknown');
  assert.equal(record(observation(setup, 'missing')), false);
  assert.equal(read(target), null);
  const next = { id: 'recheck-2' };
  assert.equal(record(observation(setup, 'installed', next)), true);
  assert.equal(record(observation(account, 'account-verified', next)), true);
  assert.equal(record(observation(setup, 'missing')), false);
  assert.equal(read(target).account, 'account-verified');
});

test('replaying discarded evidence cannot restore the projection', () => {
  const { record, read, discard } = fixture();
  assert.equal(record(observation()), true);
  discard(provider);
  assert.equal(record(observation()), true);
  assert.equal(read(target), null);
  assert.equal(record(observation(setup, 'installed', { id: 'recheck-2' })), true);
  assert.equal(read(target).installation, 'installed');
});

test('a grant cannot extend the observation past its age limit', () => {
  const { record, read, live } = fixture();
  const limit = 100 + PROVIDER_OBSERVATION_MAX_AGE_MS;
  live.grantUntil = limit + 100;
  assert.equal(record(observation(setup, 'installed', { expiresAtMs: limit + 1 })), false);
  assert.equal(record(observation(setup, 'installed', { expiresAtMs: limit })), true);
  live.now = limit - 1;
  assert.equal(read(target).installation, 'installed');
  live.now = limit;
  assert.equal(read(target), null);
  assert.equal(record(observation(setup, 'installed', { expiresAtMs: limit })), false);
});

test('rejects unlisted types, mismatched scope, invalid times, secrets, and raw output', () => {
  const { record, read } = fixture();
  const valid = observation();
  for (const input of [
    null, [], { ...valid, state: 'unknown' }, { ...valid, state: 'account-verified' },
    { ...valid, state: ['installed'] }, { ...valid, issuedAtMs: '100' }, { ...valid, issuedAtMs: 101 },
    { ...valid, issuedAtMs: -1 }, { ...valid, expiresAtMs: 100 }, { ...valid, expiresAtMs: Infinity },
    { ...valid, accessToken: 'fixture-secret' }, { ...valid, stdout: 'fixture-cli-output' },
    ...[{ profileId: 'other-profile' }, { executionIdentity: 'S-1-5-21-100-200-300-1002' },
      { digest: '0'.repeat(64) }, { version: '0.0.0' }, { operation: 'login' }, { executablePath: 'fixture' },
    ].map(changes => ({ ...valid, scope: { ...valid.scope, ...changes } })),
  ]) assert.equal(record(input), false);
  assert.equal(read(target), null);
  assert.equal(record(valid), true);
  valid.state = 'missing';
  valid.scope.runnerId = 'other-runner';
  assert.equal(read(target).installation, 'installed');
});
