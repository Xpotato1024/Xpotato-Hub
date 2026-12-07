import assert from 'node:assert/strict';
import test from 'node:test';
import { checkProvider } from './provider-onboarding-claude.mjs';

const apiKey = 'mock-claude-api-key';
const validList = { data: [{ type: 'model', id: 'claude-fixture' }] };

test('Claude onboarding requires an explicitly supplied non-blank key', async (t) => {
  const fetchImpl = t.mock.method(globalThis, 'fetch', async () => Response.json(validList));

  assert.deepEqual(await checkProvider(), { state: 'setup-required' });
  for (const missingKey of [undefined, '', ' \t', null]) {
    assert.deepEqual(await checkProvider({ apiKey: missingKey, fetchImpl }), { state: 'setup-required' });
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('Claude onboarding checks one model at the fixed HTTPS endpoint and clears its timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetchImpl = t.mock.fn(async () => Response.json(validList));

  assert.deepEqual(await checkProvider({ apiKey, fetchImpl }), { state: 'connected' });
  assert.equal(fetchImpl.mock.callCount(), 1);
  const [url, options] = fetchImpl.mock.calls[0].arguments;
  assert.equal(url, 'https://api.anthropic.com/v1/models?limit=1');
  assert.equal(options.method, 'GET');
  assert.deepEqual(options.headers, {
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
  });
  assert.equal(options.redirect, 'error');
  assert.equal(options.body, undefined);
  assert.ok(options.signal instanceof AbortSignal);

  t.mock.timers.tick(5_000);
  assert.equal(options.signal.aborted, false);
});

test('Claude onboarding distinguishes rejected auth from rate limits and other HTTP errors', async () => {
  const cases = [
    [401, 'auth-rejected'],
    [403, 'auth-rejected'],
    [429, 'unavailable'],
    [302, 'unavailable'],
    [404, 'unavailable'],
    [500, 'unavailable'],
    [529, 'unavailable'],
  ];

  for (const [status, state] of cases) {
    const json = test.mock.fn();
    const fetchImpl = test.mock.fn(async () => ({ ok: false, status, json }));
    assert.deepEqual(await checkProvider({ apiKey, fetchImpl }), { state }, `HTTP ${status}`);
    assert.equal(fetchImpl.mock.callCount(), 1);
    assert.equal(json.mock.callCount(), 0);
    assert.equal(fetchImpl.mock.calls[0].arguments[1].signal.aborted, true);
  }
});

test('Claude onboarding treats an invalid model list or network failure as unavailable', async () => {
  const payloads = [
    null,
    {},
    { data: {} },
    { data: [] },
    { data: [{ type: 'model', id: ' ' }] },
    { data: [{ type: 'other', id: 'fixture' }] },
  ];

  for (const payload of payloads) {
    const fetchImpl = async () => Response.json(payload);
    assert.deepEqual(await checkProvider({ apiKey, fetchImpl }), { state: 'unavailable' });
  }

  const invalidJson = async () => new Response('<html>fixture</html>');
  assert.deepEqual(await checkProvider({ apiKey, fetchImpl: invalidJson }), { state: 'unavailable' });

  const networkFailure = async () => { throw new Error('mock provider error details'); };
  assert.deepEqual(await checkProvider({ apiKey, fetchImpl: networkFailure }), { state: 'unavailable' });
});

test('Claude onboarding aborts when response headers or the response body time out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  for (const stall of ['headers', 'body']) {
    const fetchImpl = t.mock.fn(async (_url, { signal }) => {
      const pending = new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return stall === 'headers' ? pending : { ok: true, json: () => pending };
    });

    const result = checkProvider({ apiKey, fetchImpl });
    await Promise.resolve();
    t.mock.timers.tick(5_000);

    assert.deepEqual(await result, { state: 'unavailable' }, stall);
    assert.equal(fetchImpl.mock.calls[0].arguments[1].signal.aborted, true);
  }
});
