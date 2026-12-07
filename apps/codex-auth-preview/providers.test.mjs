import assert from 'node:assert/strict';
import test from 'node:test';
import { createProviderCheck } from './providers.mjs';

const fixtures = [
  {
    name: 'claude',
    accountMethod: 'anthropic',
    apiMethod: 'anthropic-api',
    envName: 'HUB_CODEX_AUTH_CLAUDE_API_KEY',
    url: 'https://api.anthropic.com/v1/models?limit=1',
    header: 'x-api-key',
    body: { data: [{ type: 'model', id: 'fixture-claude' }] },
  },
  {
    name: 'gemini',
    accountMethod: 'google-antigravity',
    apiMethod: 'gemini-api',
    envName: 'HUB_CODEX_AUTH_GEMINI_API_KEY',
    url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
    header: 'x-goog-api-key',
    body: { models: [{ name: 'models/fixture-gemini' }] },
  },
];

test('unknown provider names do not resolve configuration or make requests', async () => {
  const reads = [];
  let requests = 0;
  const env = Object.fromEntries(fixtures.map(({ envName }) => [envName, 'fixture-key']));
  const check = createProviderCheck({
    env: new Proxy(env, { get: (target, name) => { reads.push(name); return target[name]; } }),
    fetchImpl: async () => { requests += 1; },
  });
  for (const name of ['openai', 'Claude', 'gemini ', '__proto__', 'constructor', undefined, ['claude']]) {
    assert.equal(await check(name), undefined);
  }
  assert.deepEqual(reads, []);
  assert.equal(requests, 0);
});

test('a missing or blank preview key needs host setup even when ambient-style keys are supplied', async () => {
  const check = createProviderCheck({
    env: {
      ANTHROPIC_API_KEY: 'fixture-ambient-claude',
      GEMINI_API_KEY: 'fixture-ambient-gemini',
      GOOGLE_API_KEY: 'fixture-ambient-google',
      HUB_CODEX_AUTH_GEMINI_API_KEY: '  ',
    },
    fetchImpl: async () => assert.fail('unexpected outbound request'),
  });
  assert.deepEqual(await check('claude', 'api'), {
    mode: 'api', method: 'anthropic-api', state: 'setup-required',
  });
  assert.deepEqual(await check('gemini', 'api'), {
    mode: 'api', method: 'gemini-api', state: 'setup-required',
  });
});

for (const fixture of fixtures) {
  const { name, accountMethod, apiMethod, envName, url, header, body } = fixture;

  test(`${name} leaves an unconfigured account unchecked without reading any API key`, async () => {
    const env = Object.fromEntries(fixtures.map(provider => [provider.envName, 'fixture-key']));
    const reads = [];
    let requests = 0;
    const check = createProviderCheck({
      env: new Proxy(env, { get: (target, field) => { reads.push(field); return target[field]; } }),
      fetchImpl: async () => { requests += 1; },
    });
    const state = name === 'gemini' ? 'setup-required' : 'unavailable';
    const expected = { mode: 'account', method: accountMethod, state, checked: false };
    assert.deepEqual(await check(name), expected);
    assert.deepEqual(await check(name, 'account'), expected);
    assert.equal(await check(name, 'auto'), undefined);
    assert.deepEqual(reads, []);
    assert.equal(requests, 0);
  });

  test(`${name} checks only its configured key against the official models endpoint`, async () => {
    const apiKey = `fixture-${name}-key`;
    const env = Object.fromEntries(fixtures.map(provider => [provider.envName, ` fixture-${provider.name}-key `]));
    const calls = [];
    const check = createProviderCheck({
      env,
      fetchImpl: async (requestUrl, options) => {
        calls.push({ requestUrl, options });
        return new Response(JSON.stringify({ ...body, extra: apiKey }));
      },
    });

    assert.deepEqual(await check(name, 'api'), { mode: 'api', method: apiMethod, state: 'connected' });
    assert.equal(calls.length, 1);
    const [{ requestUrl, options }] = calls;
    assert.equal(requestUrl, url);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body, undefined);
    const expectedHeaders = name === 'claude'
      ? { [header]: apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }
      : { [header]: apiKey };
    assert.deepEqual(options.headers, expectedHeaders);
  });

  test(`${name} projects rejection and failure to state only without logging`, async t => {
    const logs = ['log', 'info', 'debug', 'warn', 'error'].map(method => t.mock.method(console, method, () => {}));
    const apiKey = 'fixture-secret';
    const cases = [
      [() => new Response(apiKey, { status: 403 }), 'auth-rejected'],
      [() => new Response(apiKey, { status: 503 }), 'unavailable'],
      [() => { throw new Error(apiKey); }, 'unavailable'],
    ];
    for (const [fetchImpl, state] of cases) {
      const check = createProviderCheck({ env: { [envName]: apiKey }, fetchImpl });
      const result = await check(name, 'api');
      assert.deepEqual(result, { mode: 'api', method: apiMethod, state });
      assert.equal(JSON.stringify(result).includes(apiKey), false);
    }
    for (const log of logs) assert.equal(log.mock.callCount(), 0);
  });
}

test('Google account preflight uses only the pinned CLI config even when it fails', async t => {
  const exeEnv = 'HUB_CODEX_AUTH_AGY_EXE';
  const hashEnv = 'HUB_CODEX_AUTH_AGY_SHA512';
  const config = { executablePath: 'C:\\fixture\\agy.exe', expectedSha512: 'a'.repeat(128) };
  const reads = [];
  const env = new Proxy({
    [exeEnv]: config.executablePath,
    [hashEnv]: config.expectedSha512,
    HUB_CODEX_AUTH_GEMINI_API_KEY: 'fixture-preview-api-key',
    GEMINI_API_KEY: 'fixture-ambient-api-key',
    GOOGLE_API_KEY: 'fixture-ambient-google-key',
  }, { get: (target, field) => { reads.push(field); return target[field]; } });
  const fetchImpl = t.mock.fn();
  const cases = [
    ['auth-required', 'auth-required', true],
    ['account-response-unverified', 'account-response-unverified', true],
    ['account-verified', 'account-verified', true],
    ['invalid-executable', 'setup-required', false],
    ['setup-required', 'setup-required', false],
    ['unavailable', 'unavailable', false],
    ['connected', 'unavailable', false],
    [undefined, 'unavailable', false],
  ];

  for (const [adapterState, state, checked] of cases) {
    reads.length = 0;
    const antigravityCheck = t.mock.fn(async () => {
      if (adapterState === undefined) throw new Error('fixture-private-output');
      return { state: adapterState, stdout: 'fixture-private-output' };
    });
    const check = createProviderCheck({ env, fetchImpl, antigravityCheck });
    assert.deepEqual(await check('gemini'), { mode: 'account', method: 'google-antigravity', state, checked });
    assert.deepEqual(reads, [exeEnv, hashEnv]);
    assert.equal(antigravityCheck.mock.callCount(), 1);
    assert.deepEqual(antigravityCheck.mock.calls[0].arguments, [config]);
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('an incomplete CLI configuration skips the checker and Codex API remains policy-only', async t => {
  const antigravityCheck = t.mock.fn();
  const fetchImpl = t.mock.fn();
  const check = createProviderCheck({
    env: { HUB_CODEX_AUTH_AGY_EXE: 'C:\\fixture\\agy.exe', OPENAI_API_KEY: 'fixture-openai-key' },
    fetchImpl,
    antigravityCheck,
  });
  assert.deepEqual(await check('gemini', 'account'), {
    mode: 'account', method: 'google-antigravity', state: 'setup-required', checked: false,
  });
  assert.equal(await check('codex', 'api'), undefined);
  assert.equal(antigravityCheck.mock.callCount(), 0);
  assert.equal(fetchImpl.mock.callCount(), 0);
});
