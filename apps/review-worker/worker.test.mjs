import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import deployedWorker, { createReviewWorker } from './worker.mjs';

const now = 1_800_000_000;
const env = {
  REVIEW_ORIGIN: 'https://reviews.fixture.test',
  ACCESS_ISSUER: 'https://access.fixture.test',
  ACCESS_AUDIENCE: 'fixture-audience',
  ACCESS_SUBJECT: 'fixture-subject',
};
const kid = 'fixture-key';
const issuerKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const untrustedKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...issuerKeys.publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
const defaultClaims = {
  type: 'app',
  iss: env.ACCESS_ISSUER,
  sub: env.ACCESS_SUBJECT,
  aud: [env.ACCESS_AUDIENCE],
  nbf: now - 5,
  iat: now - 10,
  exp: now + 30,
};
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function token(claims = {}, { key = issuerKeys.privateKey, header = {} } = {}) {
  const input = `${encode({ alg: 'RS256', kid, ...header })}.${encode({ ...defaultClaims, ...claims })}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
}

function harness({ jwks = () => Response.json({ keys: [jwk] }), nowSeconds = () => now } = {}) {
  const calls = [];
  const worker = createReviewWorker({
    nowSeconds,
    fetchJwks: async (url, options) => {
      calls.push({ url, options });
      return jwks();
    },
  });
  return { worker, calls };
}

function request(worker, pathname, { jwt, method = 'GET', bindings = env, origin = env.REVIEW_ORIGIN } = {}) {
  const headers = jwt === undefined ? {} : { 'CF-Access-Jwt-Assertion': jwt };
  return worker.fetch(new Request(`${origin}${pathname}`, { method, headers }), bindings);
}

function expectSecurityHeaders(response) {
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  for (const directive of ["default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'"]) {
    assert.ok(response.headers.get('content-security-policy')?.split('; ').includes(directive));
  }
}

const routes = ['/', '/api/reviews'];

test('authorized HTML and JSON show the same single synthetic repository and review', async () => {
  const { worker, calls } = harness();
  const jwt = token();
  const htmlResponse = await request(worker, '/', { jwt });
  const apiResponse = await request(worker, '/api/reviews', { jwt });
  for (const response of [htmlResponse, apiResponse]) {
    assert.equal(response.status, 200);
    expectSecurityHeaders(response);
  }
  assert.match(htmlResponse.headers.get('content-type'), /^text\/html\b/);
  assert.match(apiResponse.headers.get('content-type'), /^application\/json\b/);
  const html = await htmlResponse.text();
  const payload = await apiResponse.json();
  assert.deepEqual(payload, {
    repository: 'example/fixture-repo',
    reviews: [{ number: 1, title: 'Check the sample change', status: 'Approved' }],
  });
  assert.ok(html.includes(payload.repository));
  assert.ok(html.includes(payload.reviews[0].title));
  assert.ok(html.includes(payload.reviews[0].status));
  assert.ok(!html.includes(jwt));
  assert.match(html, /name="viewport"/);
  assert.doesNotMatch(html, /<script\b/i);
  const style = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const digest = createHash('sha256').update(style).digest('base64');
  assert.ok(htmlResponse.headers.get('content-security-policy').includes(`style-src 'sha256-${digest}'`));

  assert.equal(calls.length, 2);
  for (const { url, options } of calls) {
    assert.equal(url, `${env.ACCESS_ISSUER}/cdn-cgi/access/certs`);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    assert.deepEqual(options.headers, { Accept: 'application/json' });
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test('HEAD authenticates on both routes and has no body on success or denial', async () => {
  const { worker } = harness();
  const jwt = token({ aud: env.ACCESS_AUDIENCE });
  for (const route of routes) {
    const allowed = await request(worker, route, { jwt, method: 'HEAD' });
    const denied = await request(worker, route, { method: 'HEAD' });
    assert.equal(allowed.status, 200);
    assert.equal(denied.status, 403);
    for (const response of [allowed, denied]) {
      expectSecurityHeaders(response);
      assert.equal(response.body, null);
    }
  }
});

test('both routes fail closed for invalid or missing assertions', async () => {
  const cases = [
    ['missing', undefined],
    ['malformed', 'invalid.jwt.value'],
    ['oversized', 'a'.repeat(8193)],
    ['wrong audience', token({ aud: ['another-audience'] })],
    ['wrong subject', token({ sub: 'another-subject' })],
    ['wrong issuer', token({ iss: 'https://remote.fixture.test' })],
    ['organization token type', token({ type: 'org' })],
    ['missing token type', token({ type: undefined })],
    ['expired', token({ exp: now })],
    ['not yet valid', token({ nbf: now + 1 })],
    ['issued in future', token({ iat: now + 1 })],
    ['missing expiry', token({ exp: undefined })],
    ['missing not-before', token({ nbf: undefined })],
    ['missing issued-at', token({ iat: undefined })],
    ['non-numeric expiry', token({ exp: String(now + 30) })],
    ['wrong algorithm', token({}, { header: { alg: 'HS256' } })],
    ['algorithm case mismatch', token({}, { header: { alg: 'rs256' } })],
    ['unsupported critical header', token({}, { header: { crit: ['fixture'] } })],
    ['unknown key ID', token({}, { header: { kid: 'unknown' } }), 2],
    ['forged signature', token({}, { key: untrustedKeys.privateKey }), 2],
  ];
  for (const [label, jwt, expectedCalls = 0] of cases) {
    const { worker, calls } = harness();
    for (const route of routes) {
      const response = await request(worker, route, { jwt });
      assert.equal(response.status, 403, `${label} on ${route}`);
      expectSecurityHeaders(response);
      assert.equal(await response.text(), 'Forbidden');
    }
    assert.equal(calls.length, expectedCalls, label);
  }
});

test('token-supplied key URLs cannot change the JWKS destination', async () => {
  const { worker, calls } = harness();
  const jwt = token({}, {
    key: untrustedKeys.privateKey,
    header: { jku: 'https://remote.fixture.test/keys', x5u: 'https://remote.fixture.test/cert' },
  });
  assert.equal((await request(worker, '/api/reviews', { jwt })).status, 403);
  assert.deepEqual(calls.map(({ url }) => url), [`${env.ACCESS_ISSUER}/cdn-cgi/access/certs`]);
});

test('only the configured HTTPS origin, two exact routes, and GET or HEAD are accepted', async () => {
  const { worker, calls } = harness();
  const jwt = token();
  const rejected = [
    ['/api/reviews', { origin: 'https://remote.fixture.test' }],
    ['/', { origin: 'http://reviews.fixture.test' }],
    ['/', { origin: 'https://reviews.fixture.test:8443' }],
    ['/api/reviews/', {}],
    ['/api/reviews?repo=remote', {}],
    ['/api/reviews/remote', {}],
    ['/api/live', {}],
    ['/index.html', {}],
    ['//remote.fixture.test/api/reviews', {}],
  ];
  for (const [route, options] of rejected) {
    const response = await request(worker, route, { ...options, jwt });
    assert.equal(response.status, 404, route);
    expectSecurityHeaders(response);
    assert.equal(await response.text(), 'Not found');
  }
  for (const route of routes) {
    const response = await request(worker, route, { method: 'POST', jwt });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET, HEAD');
    expectSecurityHeaders(response);
  }
  assert.equal(calls.length, 0);
});

test('missing or noncanonical configuration denies access before JWKS retrieval', async () => {
  const { worker, calls } = harness();
  const jwt = token();
  for (const overrides of [
    { REVIEW_ORIGIN: undefined },
    { REVIEW_ORIGIN: 'https://reviews.fixture.test/' },
    { REVIEW_ORIGIN: 'http://reviews.fixture.test' },
    { ACCESS_ISSUER: 'https://access.fixture.test/tenant' },
    { ACCESS_ISSUER: 'https://user@access.fixture.test' },
    { ACCESS_ISSUER: 'http://access.fixture.test' },
    { ACCESS_AUDIENCE: '' },
    { ACCESS_SUBJECT: undefined },
  ]) {
    for (const route of routes) {
      const response = await request(worker, route, { jwt, bindings: { ...env, ...overrides } });
      assert.equal(response.status, 503);
      expectSecurityHeaders(response);
    }
  }
  const response = await request(deployedWorker, '/', { bindings: {} });
  assert.equal(response.status, 503);
  expectSecurityHeaders(response);
  assert.equal(calls.length, 0);
});

test('JWKS transport, size, format, and key selection failures deny access', async () => {
  const cases = [
    ['request failure', () => { throw new Error('unreachable'); }],
    ['HTTP redirect', () => Response.redirect('https://remote.fixture.test/keys', 302)],
    ['opaque redirect', () => Object.defineProperty(Response.error(), 'type', { value: 'opaqueredirect' })],
    ['followed redirect', () => Object.defineProperty(
      Response.json({ keys: [jwk] }), 'redirected', { value: true },
    )],
    ['unexpected success status', () => Response.json({ keys: [jwk] }, { status: 201 })],
    ['invalid JSON', () => new Response('not JSON')],
    ['large content length', () => new Response('{}', { headers: { 'Content-Length': '65537' } })],
    ['large body without content length', () => new Response('x'.repeat(65537))],
    ['too many keys', () => Response.json({ keys: Array(33).fill(jwk) })],
    ['duplicate key ID', () => Response.json({ keys: [jwk, jwk] })],
    ['incompatible key algorithm', () => Response.json({ keys: [{ ...jwk, alg: 'RS512' }] })],
  ];
  const jwt = token();
  for (const [label, jwks] of cases) {
    const { worker, calls } = harness({ jwks });
    const response = await request(worker, '/api/reviews', { jwt });
    assert.equal(response.status, 403, label);
    expectSecurityHeaders(response);
    assert.equal(await response.text(), 'Forbidden');
    assert.deepEqual(calls.map(({ url }) => url), [`${env.ACCESS_ISSUER}/cdn-cgi/access/certs`], label);
  }
});

test('an assertion that expires during key retrieval is denied', async () => {
  let currentTime = now;
  const { worker } = harness({
    nowSeconds: () => currentTime,
    jwks: () => {
      currentTime = now + 30;
      return Response.json({ keys: [jwk] });
    },
  });
  assert.equal((await request(worker, '/', { jwt: token() })).status, 403);
});
