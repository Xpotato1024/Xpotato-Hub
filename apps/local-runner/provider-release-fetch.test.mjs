import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { createProviderReleaseFetch } from './provider-release-fetch.mjs';

const codex = PROVIDER_RELEASE_CATALOG.find(({ provider }) => provider === 'codex');
const direct = PROVIDER_RELEASE_CATALOG.filter(({ provider }) => provider !== 'codex');
const cdn = 'https://release-assets.githubusercontent.com';
const assetPath = '/github-production-release-asset/123456/12345678-1234-1234-1234-123456789abc';
const signedAsset = `${cdn}${assetPath}?sig=fixture%2Bsignature&jwt=fixture-token`;
const invalidResponse = { code: 'PROVIDER_RESPONSE_INVALID', message: 'PROVIDER_RESPONSE_INVALID' };

function response(url, { redirected = false, body = 'fixture bytes', ...init } = {}) {
  return Object.defineProperties(new Response(body, init), {
    url: { value: url },
    redirected: { value: redirected },
  });
}

function assertRequest(options, signal) {
  assert.strictEqual(options.signal, signal);
  assert.deepEqual(options, {
    method: 'GET', signal, redirect: 'manual', credentials: 'omit',
    referrer: '', referrerPolicy: 'no-referrer', headers: { 'accept-encoding': 'identity' },
  });
}

test('only exact bundled URLs reach the transport', async () => {
  const fetchArtifact = createProviderReleaseFetch({ fetch: () => assert.fail('unexpected request') });
  for (const url of [
    'http://localhost:4173/codex.exe', `${codex.url}?download=1`, `${codex.url}#`,
    codex.url.replace('.exe', '.sha256'), codex.url.replace('https:', 'http:'),
    codex.url.replace('github.com', 'github.com:443'), new URL(codex.url), signedAsset,
  ]) {
    await assert.rejects(fetchArtifact(url), { code: 'PROVIDER_ARTIFACT_UNAVAILABLE' });
  }
});

test('direct downloads use identity encoding and drop request and response credentials', async () => {
  const { signal } = new AbortController();
  for (const artifact of PROVIDER_RELEASE_CATALOG) {
    const upstream = response(artifact.url, { headers: {
      'content-encoding': 'identity', 'content-length': String(artifact.size),
      'set-cookie': 'fixture=only', 'x-extra': 'fixture',
    } });
    const fetchArtifact = createProviderReleaseFetch({ fetch: async (url, options) => {
      assert.equal(url, artifact.url);
      assertRequest(options, signal);
      return upstream;
    } });
    const result = await fetchArtifact(artifact.url, {
      signal, redirect: 'follow', credentials: 'include', referrer: 'https://example.invalid',
      headers: { 'accept-encoding': 'gzip', authorization: 'fixture', cookie: 'fixture' },
    });
    assert.equal(result.status, 200);
    assert.equal(result.url, artifact.url);
    assert.equal(result.redirected, false);
    assert.deepEqual([...result.headers], [
      ['content-encoding', 'identity'], ['content-length', String(artifact.size)],
    ]);
    assert.strictEqual(result.body, upstream.body);
    assert.equal(await new Response(result.body).text(), 'fixture bytes');
  }
});

test('Codex follows one official 302 after cleanup and uses a fresh location on each call', async () => {
  const { signal } = new AbortController();
  const cancelled = Promise.withResolvers();
  const cancelStarted = Promise.withResolvers();
  const calls = [];
  const nextAsset = signedAsset.replace('fixture-token', 'next-fixture-token');
  const fetchArtifact = createProviderReleaseFetch({ fetch: async (url, options) => {
    assertRequest(options, signal);
    calls.push(url);
    if (calls.length === 1) {
      return response(codex.url, {
        status: 302, headers: { location: signedAsset.replace(cdn, `${cdn}:443`) },
        body: new ReadableStream({ cancel() { cancelStarted.resolve(); return cancelled.promise; } }),
      });
    }
    if (calls.length === 3) return response(codex.url, { status: 302, headers: { location: nextAsset } });
    return response(url, { headers: { 'set-cookie': 'fixture=only', 'x-signed-url': url } });
  } });

  const pending = fetchArtifact(codex.url, { signal });
  await Promise.race([cancelStarted.promise, pending]);
  assert.deepEqual(calls, [codex.url]);
  cancelled.resolve();
  for (const result of [await pending, await fetchArtifact(codex.url, { signal })]) {
    assert.equal(result.status, 200);
    assert.equal(result.url, codex.url);
    assert.equal(result.redirected, false);
    assert.deepEqual([...result.headers], []);
    assert.equal(await new Response(result.body).text(), 'fixture bytes');
  }
  assert.deepEqual(calls, [codex.url, signedAsset, codex.url, nextAsset]);
});

test('Antigravity and Claude reject even the official CDN as a redirect destination', async () => {
  for (const artifact of direct) {
    const redirect = response(artifact.url, { status: 302, headers: { location: signedAsset } });
    let calls = 0;
    const fetchArtifact = createProviderReleaseFetch({ fetch: async () => { calls++; return redirect; } });
    await assert.rejects(fetchArtifact(artifact.url), invalidResponse);
    assert.equal(calls, 1);
    assert.equal(redirect.bodyUsed, true);
  }
});

test('Codex rejects invalid redirect locations and discards each response', async () => {
  for (const location of [
    null, 'not a URL', '//release-assets.githubusercontent.com' + assetPath,
    signedAsset.replace('https:', 'http:'), signedAsset.replace('https:', 'file:'),
    signedAsset.replace(cdn, `${cdn}.example.invalid`), signedAsset.replace(cdn, `${cdn}.`),
    signedAsset.replace(cdn, 'https://localhost'), signedAsset.replace(cdn, 'https://127.0.0.1'),
    signedAsset.replace(cdn, `${cdn}:444`), signedAsset.replace(cdn, `${cdn}:0443`),
    signedAsset.replace('https://', 'https://user:pass@'), signedAsset.replace('https://', 'https://@'),
    signedAsset.replace('https://', 'https:///'), signedAsset.replace('https://', 'https://\\'),
    signedAsset.replace(assetPath, '/other-path'), signedAsset.replace(assetPath, `/other/..${assetPath}`),
    signedAsset.replace(assetPath, `${assetPath}/extra`), `${signedAsset}#`, `${signedAsset}&bad=%ZZ`,
    `${signedAsset}, ${signedAsset}`,
  ]) {
    const headers = location === null ? {} : { location };
    const redirect = response(codex.url, { status: 302, headers });
    const calls = [];
    const fetchArtifact = createProviderReleaseFetch({ fetch: async (url) => { calls.push(url); return redirect; } });
    await assert.rejects(fetchArtifact(codex.url), invalidResponse);
    assert.deepEqual(calls, [codex.url]);
    assert.equal(redirect.bodyUsed, true);
  }
});

test('Codex rejects every second redirect and initial redirect statuses other than 302', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    for (const allowedFirstHop of status === 302 ? [true] : [false, true]) {
      const failure = response(allowedFirstHop ? signedAsset : codex.url, {
        status, headers: { location: signedAsset },
      });
      const initial = response(codex.url, { status: 302, headers: { location: signedAsset } });
      const responses = allowedFirstHop ? [initial, failure] : [failure];
      const fetchArtifact = createProviderReleaseFetch({ fetch: async () => responses.shift() });
      await assert.rejects(fetchArtifact(codex.url), invalidResponse);
      assert.deepEqual(responses, []);
      assert.equal(failure.bodyUsed, true);
    }
  }
});

test('rejects an unexpected effective URL, prior redirect, or invalid binary metadata', async () => {
  for (const upstream of [
    response(signedAsset, { status: 302, headers: { location: signedAsset } }),
    response(codex.url, { redirected: true }),
    response(codex.url, { status: 206 }),
    response(codex.url, { headers: { 'content-encoding': 'gzip' } }),
    response(codex.url, { headers: { 'content-length': '1' } }),
    response(codex.url, { body: null }),
  ]) {
    const calls = [];
    const fetchArtifact = createProviderReleaseFetch({ fetch: async (url) => { calls.push(url); return upstream; } });
    await assert.rejects(fetchArtifact(codex.url), invalidResponse);
    assert.deepEqual(calls, [codex.url]);
    if (upstream.body) assert.equal(upstream.bodyUsed, true);
  }
});

test('aborting during redirect cleanup prevents the second request', async () => {
  const controller = new AbortController();
  const reason = new Error('fixture abort');
  const calls = [];
  const fetchArtifact = createProviderReleaseFetch({ fetch: async (url) => {
    calls.push(url);
    return response(url, {
      status: 302, headers: { location: signedAsset },
      body: new ReadableStream({ cancel() { controller.abort(reason); } }),
    });
  } });
  const options = { signal: controller.signal };
  await assert.rejects(fetchArtifact(codex.url, options), (error) => error === reason);
  await assert.rejects(fetchArtifact(codex.url, options), (error) => error === reason);
  assert.deepEqual(calls, [codex.url]);
});

test('transport and cancellation errors do not expose the signed URL', async () => {
  const fetchArtifact = createProviderReleaseFetch({ fetch: async (url) => {
    if (url === codex.url) return response(url, { status: 302, headers: { location: signedAsset } });
    throw new Error(url);
  } });
  await assert.rejects(fetchArtifact(codex.url), (error) => {
    assert.equal(error.message, 'PROVIDER_DOWNLOAD_FAILED');
    assert.equal(error.cause, undefined);
    return true;
  });

  const calls = [];
  const failingCleanup = createProviderReleaseFetch({ fetch: async (url) => {
    calls.push(url);
    return response(url, {
      status: 302, headers: { location: signedAsset },
      body: new ReadableStream({ cancel() { throw new Error(signedAsset); } }),
    });
  } });
  await assert.rejects(failingCleanup(codex.url), invalidResponse);
  assert.deepEqual(calls, [codex.url]);
});
