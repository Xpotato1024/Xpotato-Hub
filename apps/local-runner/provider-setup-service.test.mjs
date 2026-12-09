import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { createProviderSetupService } from './provider-setup-service.mjs';

const userDataDirectory = resolve('fixture-runner-data');
const executablePath = join(userDataDirectory, 'provider-bootstrap', 'codex.exe');
const identity = Object.freeze({
  endpointId: 'endpoint-1',
  runnerId: 'runner-1',
  certificateFingerprint: 'AA:'.repeat(31) + 'AA',
  executionIdentity: 'fixture-os-user',
  profileId: 'fixed-edit',
  installMode: 'user',
  userDataDirectory,
});

function grantFor(provider, operation = 'provider-setup') {
  const { version, digest } = PROVIDER_RELEASE_CATALOG.find((release) => release.provider === provider);
  return { ...identity, provider, version, digest, operation };
}

function fixture(provider = 'codex') {
  const state = {
    identity, grants: [grantFor(provider)], executable: executablePath, account: 'account-verified',
    bootstrapStatus: 'installed',
  };
  const calls = [];
  const grantChecks = [];
  const approvedPlan = Object.freeze({ fixture: 'bootstrap plan object' });
  const service = createProviderSetupService({
    readRunnerIdentity: () => state.identity,
    evaluateGrant(scope) {
      grantChecks.push(scope);
      return state.grants.some((grant) => Object.keys(scope).every((field) => grant[field] === scope[field]));
    },
    async findExistingCli(input) {
      calls.push(['locate', input]);
      return state.executable;
    },
    async probeAccount(input) {
      calls.push(['probe', input]);
      if (state.account instanceof Error) throw state.account;
      return state.account;
    },
  }, (options) => {
    calls.push(['bootstrap', options]);
    return {
      plan(...args) {
        calls.push(['plan', ...args]);
        return approvedPlan;
      },
      async install(plan) {
        calls.push(['install', plan]);
        assert.equal(plan, approvedPlan);
        if (state.bootstrapStatus instanceof Error) throw state.bootstrapStatus;
        state.executable = executablePath;
        return { status: state.bootstrapStatus, executablePath, raw: 'private installer output' };
      },
    };
  });
  return { service, state, calls, grantChecks };
}

test('plan projects only bundled public release data and rejects unknown providers', async () => {
  const { service, calls, grantChecks } = fixture();
  for (const { provider, version, platform, arch, origin, size } of PROVIDER_RELEASE_CATALOG) {
    assert.deepEqual(service.plan(provider), {
      state: 'setup-plan', provider, version, platform, arch, origin, size, installMode: 'user',
    });
  }
  assert.deepEqual(service.plan({ provider: 'codex', version: '0.0.0' }), { state: 'unsupported-provider' });
  assert.deepEqual(await service.setup('__proto__'), { state: 'unsupported-provider' });
  assert.deepEqual(calls, []);
  assert.deepEqual(grantChecks, []);
});

test('missing, wrong-scope and revoked setup approvals do not locate, install or probe', async () => {
  const grant = grantFor('codex');
  const cases = [
    [],
    [grantFor('anthropic')],
    [grantFor('codex', 'provider-account-consent')],
    ...['endpointId', 'runnerId', 'certificateFingerprint', 'executionIdentity', 'profileId',
      'installMode', 'userDataDirectory', 'version', 'digest'].map((field) => [{ ...grant, [field]: 'different' }]),
  ];
  for (const grants of cases) {
    const { service, state, calls } = fixture();
    state.grants = grants;
    assert.deepEqual(await service.setup('codex'), { state: 'setup-denied', provider: 'codex' });
    assert.deepEqual(calls, []);
  }

  const { service, state, calls } = fixture();
  state.grants.push(grantFor('codex', 'provider-account-consent'));
  assert.equal((await service.setup('codex')).state, 'account-verified');
  calls.length = 0;
  state.grants = [grantFor('codex', 'provider-account-consent')];
  assert.equal((await service.setup('codex')).state, 'setup-denied');
  assert.deepEqual(calls, []);
});

test('both approvals allow either entry point to reuse a verified CLI and account', async () => {
  const { service, state, calls } = fixture();
  state.grants.push(grantFor('codex', 'provider-account-consent'));
  const result = { state: 'account-verified', provider: 'codex', cli: 'reused' };
  assert.deepEqual(await service.setup('codex'), result);
  assert.deepEqual(await service.recommendAccountConsent('codex'), result);
  assert.deepEqual(calls.map(([action]) => action), ['locate', 'probe', 'locate', 'probe']);
  assert.deepEqual(calls[1][1], { provider: 'codex', identity, executablePath });
});

test('setup installs the pinned CLI and reuses it on retry without probing when only setup is approved', async () => {
  const { service, state, calls } = fixture();
  state.executable = null;
  assert.deepEqual(await service.setup('codex'), {
    state: 'account-consent-required', provider: 'codex', cli: 'installed',
  });
  assert.deepEqual(await service.setup('codex'), {
    state: 'account-consent-required', provider: 'codex', cli: 'reused',
  });
  assert.deepEqual(calls.map(([action]) => action), ['locate', 'bootstrap', 'plan', 'install', 'locate']);
  assert.equal(calls[1][1].catalog, PROVIDER_RELEASE_CATALOG);
  assert.equal(calls[1][1].userDataDirectory, userDataDirectory);
  assert.deepEqual(calls[2].slice(1), ['codex', grantFor('codex').version]);

  calls.length = 0;
  state.grants.push(grantFor('codex', 'provider-account-consent'));
  assert.deepEqual(await service.setup('codex'), { state: 'account-verified', provider: 'codex', cli: 'reused' });
  assert.deepEqual(calls.map(([action]) => action), ['locate', 'probe']);
});

test('a verified bootstrap reuse is preserved and installer errors stay private', async () => {
  const { service, state, calls } = fixture();
  state.executable = null;
  state.bootstrapStatus = 'reused';
  assert.deepEqual(await service.setup('codex'), {
    state: 'account-consent-required', provider: 'codex', cli: 'reused',
  });
  assert.deepEqual(calls.map(([action]) => action), ['locate', 'bootstrap', 'plan', 'install']);

  state.executable = null;
  state.bootstrapStatus = new Error('private installer diagnostic');
  calls.length = 0;
  assert.deepEqual(await service.setup('codex'), { state: 'cli-unavailable', provider: 'codex' });
  assert.deepEqual(calls.map(([action]) => action), ['locate', 'bootstrap', 'plan', 'install']);
});

test('only a separate exact owner consent action can yield an official account recommendation', async () => {
  for (const [provider, flow] of [
    ['codex', 'codex-chatgpt-device-code'],
    ['google-antigravity', 'antigravity-cli-login'],
    ['anthropic', 'claude-cli-login'],
  ]) {
    const { service, state, calls } = fixture(provider);
    state.account = 'auth-required';
    assert.deepEqual(await service.setup(provider), { state: 'account-consent-required', provider, cli: 'reused' });
    assert.deepEqual(calls.map(([action]) => action), ['locate']);
    calls.length = 0;
    assert.deepEqual(await service.recommendAccountConsent(provider), { state: 'setup-denied', provider });
    state.grants.push({ ...grantFor(provider, 'provider-account-consent'), endpointId: 'different' });
    assert.deepEqual(await service.setup(provider), { state: 'account-consent-required', provider, cli: 'reused' });
    assert.deepEqual(calls.map(([action]) => action), ['locate']);
    calls.length = 0;
    assert.deepEqual(await service.recommendAccountConsent(provider), { state: 'setup-denied', provider });
    assert.deepEqual(calls, []);
    state.grants.push(grantFor(provider, 'provider-account-consent'));
    assert.deepEqual(await service.setup(provider), { state: 'account-consent-required', provider, cli: 'reused' });
    assert.deepEqual(await service.recommendAccountConsent(provider), {
      state: 'official-account-flow', provider, cli: 'reused', flow,
    });
    assert.deepEqual(calls.map(([action]) => action), ['locate', 'probe', 'locate', 'probe']);

    calls.length = 0;
    state.executable = null;
    assert.deepEqual(await service.recommendAccountConsent(provider), { state: 'cli-required', provider });
    assert.deepEqual(calls.map(([action]) => action), ['locate']);
  }
});

test('unknown, rejected and malformed account results never recommend login', async () => {
  const { service, state } = fixture();
  state.grants.push(grantFor('codex', 'provider-account-consent'));
  for (const result of ['unknown', 'auth-rejected', new Error('private probe error'), {
    state: 'auth-required', raw: 'private probe output',
  }]) {
    state.account = result;
    const expected = {
      state: result === 'auth-rejected' ? 'account-denied' : 'account-unknown', provider: 'codex', cli: 'reused',
    };
    assert.deepEqual(await service.setup('codex'), expected);
    assert.deepEqual(await service.recommendAccountConsent('codex'), expected);
  }
});

test('a scope change during CLI lookup prevents install even when the new identity has a grant', async () => {
  const { service, state, calls } = fixture();
  state.executable = null;
  const pending = service.setup('codex');
  state.identity = { ...identity, certificateFingerprint: 'BB:'.repeat(31) + 'BB' };
  state.grants.push({ ...grantFor('codex'), ...state.identity });
  assert.equal((await pending).state, 'setup-denied');
  assert.deepEqual(calls.map(([action]) => action), ['locate']);
});

test('setup skips the probe if account consent is revoked during CLI lookup', async () => {
  const { service, state, calls } = fixture();
  state.grants.push(grantFor('codex', 'provider-account-consent'));
  const pending = service.setup('codex');
  state.grants.pop();
  assert.deepEqual(await pending, { state: 'account-consent-required', provider: 'codex', cli: 'reused' });
  assert.deepEqual(calls.map(([action]) => action), ['locate']);
});

test('setup discards the account observation when only account consent is revoked during the probe', async () => {
  const { service, state, calls } = fixture();
  state.grants.push(grantFor('codex', 'provider-account-consent'));
  let finishProbe;
  state.account = new Promise((resolveAccount) => {
    finishProbe = resolveAccount;
  });

  const pending = service.setup('codex');
  await Promise.resolve();
  assert.deepEqual(calls.map(([action]) => action), ['locate', 'probe']);
  state.grants.pop();
  finishProbe('account-verified');

  assert.deepEqual(await pending, { state: 'account-consent-required', provider: 'codex', cli: 'reused' });
});

test('owner consent revoked during the probe prevents the recommendation', async () => {
  const { service, state, calls } = fixture();
  state.account = 'auth-required';
  state.grants.push(grantFor('codex', 'provider-account-consent'));
  const pending = service.recommendAccountConsent('codex');
  await Promise.resolve();
  assert.deepEqual(calls.map(([action]) => action), ['locate', 'probe']);
  state.grants.pop();
  assert.equal((await pending).state, 'setup-denied');
});

test('an absent or non-user-mode execution identity denies setup even with matching grants', async () => {
  for (const current of [null, { ...identity, executionIdentity: '' }, { ...identity, installMode: 'machine' }]) {
    const { service, state, calls, grantChecks } = fixture();
    state.identity = current;
    state.grants = [{ ...grantFor('codex'), ...current }];
    assert.equal((await service.setup('codex')).state, 'setup-denied');
    assert.deepEqual(calls, []);
    assert.deepEqual(grantChecks, []);
  }
});
