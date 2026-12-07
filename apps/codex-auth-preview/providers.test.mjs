import assert from 'node:assert/strict';
import test from 'node:test';
import { createProviderCheck } from './providers.mjs';

const fixtures = [
  {
    name: 'claude',
    envName: 'HUB_CODEX_AUTH_CLAUDE_API_KEY',
    url: 'https://api.anthropic.com/v1/models?limit=1',
    header: 'x-api-key',
    body: { data: [{ type: 'model', id: 'fixture-claude' }] },
  },
  {
    name: 'gemini',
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
  assert.deepEqual(await check('claude'), { state: 'setup-required' });
  assert.deepEqual(await check('gemini'), { state: 'setup-required' });
});

for (const fixture of fixtures) {
  const { name, envName, url, header, body } = fixture;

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

    assert.deepEqual(await check(name), { state: 'connected' });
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
      const result = await check(name);
      assert.deepEqual(result, { state });
      assert.equal(JSON.stringify(result).includes(apiKey), false);
    }
    for (const log of logs) assert.equal(log.mock.callCount(), 0);
  });
}
