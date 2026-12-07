import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';

const ARTIFACTS_BY_URL = new Map(PROVIDER_RELEASE_CATALOG.map((artifact) => [artifact.url, artifact]));
const GITHUB_ASSET_ORIGIN = 'https://release-assets.githubusercontent.com';
const GITHUB_ASSET_PATH = /^\/github-production-release-asset\/[1-9][0-9]*\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function codexRedirect(location) {
  const url = location === null ? null : URL.parse(location);
  if (!url || url.origin !== GITHUB_ASSET_ORIGIN || !GITHUB_ASSET_PATH.test(url.pathname)
    || /[\s\\#]|%(?![a-fA-F0-9]{2})/u.test(location)) return null;
  const pathAndQuery = url.pathname + url.search;
  if (location !== `${GITHUB_ASSET_ORIGIN}${pathAndQuery}`
    && location !== `${GITHUB_ASSET_ORIGIN}:443${pathAndQuery}`) return null;
  return url.href;
}

async function discard(response) {
  try {
    await response.body?.cancel();
  } catch {
    // A transport error may contain the signed asset URL.
    fail('PROVIDER_RESPONSE_INVALID');
  }
}

// The injectable fetch is for trusted Runner code and fixture tests. The only
// per-call input used from bootstrap's options is its download AbortSignal.
export function createProviderReleaseFetch({ fetch = globalThis.fetch } = {}) {
  async function request(url, signal) {
    signal?.throwIfAborted();
    let response;
    try {
      response = await fetch(url, {
        method: 'GET', signal, redirect: 'manual', credentials: 'omit',
        referrer: '', referrerPolicy: 'no-referrer',
        headers: { 'accept-encoding': 'identity' },
      });
    } catch {
      signal?.throwIfAborted();
      fail('PROVIDER_DOWNLOAD_FAILED');
    }
    if (signal?.aborted || response.url !== url || response.redirected !== false) {
      await discard(response);
      signal?.throwIfAborted();
      fail('PROVIDER_RESPONSE_INVALID');
    }
    return response;
  }

  return async function fetchArtifact(url, { signal } = {}) {
    const artifact = ARTIFACTS_BY_URL.get(url);
    if (!artifact) fail('PROVIDER_ARTIFACT_UNAVAILABLE');

    let response = await request(artifact.url, signal);
    if (artifact.provider === 'codex' && response.status === 302) {
      const target = codexRedirect(response.headers.get('location'));
      await discard(response);
      if (!target) fail('PROVIDER_RESPONSE_INVALID');
      response = await request(target, signal);
    }

    const encoding = response.headers.get('content-encoding');
    const length = response.headers.get('content-length');
    if (response.status !== 200 || !response.body
      || (encoding !== null && encoding !== 'identity')
      || (length !== null && length !== String(artifact.size))) {
      await discard(response);
      fail('PROVIDER_RESPONSE_INVALID');
    }

    // Bootstrap still verifies the exact streamed size and pinned digest.
    // Only expose the response metadata it needs, scoped to the catalog URL.
    const headers = new Headers();
    if (encoding !== null) headers.set('content-encoding', encoding);
    if (length !== null) headers.set('content-length', length);
    return { status: 200, url: artifact.url, redirected: false, headers, body: response.body };
  };
}
