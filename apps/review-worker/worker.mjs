const ASSERTION_HEADER = 'cf-access-jwt-assertion';
const MAX_TOKEN_LENGTH = 8192;
const MAX_JWKS_BYTES = 64 * 1024;
const MAX_JWKS_KEYS = 32;
const JWKS_TIMEOUT_MS = 2000;
const BASE_CSP = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const fixture = {
  repository: 'example/fixture-repo',
  reviews: [{ number: 1, title: 'Check the sample change', status: 'Approved' }],
};

const styles = `
:root { color-scheme: light; font-family: system-ui, sans-serif; background: #f5f7fb; color: #152338; }
body { margin: 0; }
main { max-width: 32rem; margin: 0 auto; padding: clamp(1rem, 5vw, 2.5rem); }
h1 { margin: 0 0 .25rem; }
.repository { margin: 0 0 1rem; overflow-wrap: anywhere; color: #475569; }
article { padding: 1rem; background: white; border: 1px solid #cbd5e1; border-radius: .75rem; }
h2 { margin: 0 0 .5rem; font-size: 1.05rem; }
.status { margin: 0; color: #176044; font-weight: 600; }
`;
const review = fixture.reviews[0];
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Review fixture</title>
  <style>${styles}</style>
</head>
<body>
  <main>
    <h1>Review fixture</h1>
    <p class="repository">${fixture.repository}</p>
    <article>
      <h2>#${review.number} ${review.title}</h2>
      <p class="status">${review.status}</p>
    </article>
  </main>
</body>
</html>`;

function respond(method, status, body, contentType = 'text/plain; charset=utf-8', extra = {}) {
  return new Response(method === 'HEAD' ? null : body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Security-Policy': BASE_CSP,
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

function canonicalHttpsOrigin(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

function configuredIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.trim() === value;
}

function configuration(env) {
  const origin = canonicalHttpsOrigin(env.REVIEW_ORIGIN);
  const issuer = canonicalHttpsOrigin(env.ACCESS_ISSUER);
  const audience = env.ACCESS_AUDIENCE;
  const subject = env.ACCESS_SUBJECT;
  if (!origin || !issuer || !configuredIdentifier(audience) || !configuredIdentifier(subject)) return null;
  return { origin, issuer, audience, subject };
}

function base64urlBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Invalid base64url');
  }
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (character) => character.charCodeAt(0));
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parsePart(part) {
  return JSON.parse(decoder.decode(base64urlBytes(part)));
}

function validClaims(claims, config, now) {
  if (!isObject(claims) || claims.iss !== config.issuer || claims.sub !== config.subject) return false;
  if (claims.type !== 'app') return false;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.every(configuredIdentifier) || !audiences.includes(config.audience)) return false;
  const { exp, nbf, iat } = claims;
  return [now, exp, nbf, iat].every((value) => Number.isSafeInteger(value) && value >= 0)
    && nbf <= now && iat <= now && now < exp;
}

async function readJwks(response) {
  if (response.status !== 200 || response.redirected || !response.body) throw new Error('JWKS unavailable');
  const length = response.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_JWKS_BYTES)) {
    throw new Error('Invalid JWKS length');
  }

  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_JWKS_BYTES);
  let lengthRead = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > MAX_JWKS_BYTES - lengthRead) throw new Error('JWKS too large');
      bytes.set(value, lengthRead);
      lengthRead += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const { keys } = JSON.parse(decoder.decode(bytes.subarray(0, lengthRead)));
  if (!Array.isArray(keys) || keys.length > MAX_JWKS_KEYS) throw new Error('Invalid JWKS');
  return keys;
}

async function fetchKeys(issuer, fetchJwks) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), JWKS_TIMEOUT_MS);
  try {
    const response = await fetchJwks(`${issuer}/cdn-cgi/access/certs`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      // Miniflare supports manual mode, and readJwks rejects redirect responses.
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
    });
    return await readJwks(response);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

function selectKey(keys, kid) {
  const matches = keys.filter((key) => isObject(key) && key.kid === kid);
  if (matches.length !== 1) return null;
  const key = matches[0];
  if (key.kty !== 'RSA' || (key.alg !== undefined && key.alg !== 'RS256')
      || (key.use !== undefined && key.use !== 'sig')
      || (key.key_ops !== undefined && (!Array.isArray(key.key_ops) || !key.key_ops.includes('verify')))) {
    return null;
  }
  if (typeof key.n !== 'string' || key.n.length > 683 || typeof key.e !== 'string' || key.e.length > 6) return null;
  const modulus = base64urlBytes(key.n);
  if (modulus[0] === 0 || modulus.length < 256 || (modulus.length === 256 && modulus[0] < 128)) return null;
  return { kty: 'RSA', n: key.n, e: key.e };
}

async function authorized(assertion, config, fetchJwks, nowSeconds) {
  if (!assertion || assertion.length > MAX_TOKEN_LENGTH) return false;
  const parts = assertion.split('.');
  if (parts.length !== 3) return false;
  const [encodedHeader, encodedClaims, encodedSignature] = parts;
  try {
    const header = parsePart(encodedHeader);
    if (!isObject(header) || header.alg !== 'RS256' || !configuredIdentifier(header.kid)
        || 'crit' in header || 'b64' in header) return false;
    const claims = parsePart(encodedClaims);
    if (!validClaims(claims, config, nowSeconds())) return false;
    const signature = base64urlBytes(encodedSignature);
    if (signature.length < 256 || signature.length > 512) return false;

    const jwk = selectKey(await fetchKeys(config.issuer, fetchJwks), header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, {
      name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256',
    }, false, ['verify']);
    const verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, signature, encoder.encode(`${encodedHeader}.${encodedClaims}`),
    );
    return verified && validClaims(claims, config, nowSeconds());
  } catch {
    return false;
  }
}

export function createReviewWorker({
  fetchJwks = (url, options) => fetch(url, options),
  nowSeconds = () => Math.floor(Date.now() / 1000),
} = {}) {
  return {
    async fetch(request, env = {}) {
      const { method } = request;
      const config = configuration(env);
      if (!config) return respond(method, 503, 'Service unavailable');

      const url = new URL(request.url);
      const isHtml = url.pathname === '/';
      if ((!isHtml && url.pathname !== '/api/reviews') || url.href !== `${config.origin}${url.pathname}`) {
        return respond(method, 404, 'Not found');
      }
      if (method !== 'GET' && method !== 'HEAD') {
        return respond(method, 405, 'Method not allowed', undefined, { Allow: 'GET, HEAD' });
      }
      if (!(await authorized(request.headers.get(ASSERTION_HEADER), config, fetchJwks, nowSeconds))) {
        return respond(method, 403, 'Forbidden');
      }

      if (!isHtml) return respond(method, 200, JSON.stringify(fixture), 'application/json; charset=utf-8');
      const digest = await crypto.subtle.digest('SHA-256', encoder.encode(styles));
      const styleHash = btoa(String.fromCharCode(...new Uint8Array(digest)));
      return respond(method, 200, html, 'text/html; charset=utf-8', {
        'Content-Security-Policy': `${BASE_CSP}; style-src 'sha256-${styleHash}'`,
      });
    },
  };
}

export default createReviewWorker();
