import { constants } from 'node:crypto';
import { createServer, request } from 'node:https';
import { createSecureContext } from 'node:tls';
import { fail, fields, MAX_BODY, PREFIX, validId } from './protocol.mjs';
import { MAX_TEXT_BYTES, REVIEW_PROFILE } from './document-review.mjs';

async function readJson(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) fail(413, 'JSON body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    fail(400, 'Expected UTF-8 JSON');
  }
}

function getIdentity(socket) {
  const cert = socket.getPeerX509Certificate();
  if (!cert) fail(401, 'Client certificate required');
  return { fingerprint: cert.fingerprint256, validFrom: Date.parse(cert.validFrom), validTo: Date.parse(cert.validTo) };
}

async function handle(hub, req) {
  if (req.method !== 'POST' || !req.url.startsWith(PREFIX)) fail(404, 'Runner route not found');
  const action = req.url.slice(PREFIX.length);
  if (!['join', 'status', 'claim', 'start', 'result'].includes(action)) fail(404, 'Runner route not found');
  const identity = getIdentity(req.socket);
  if (req.headers.origin || req.headers['content-type'] !== 'application/json') fail(415, 'Expected Runner JSON request');
  if (action !== 'join') {
    const enrollment = hub.status(identity);
    if (action !== 'status' && enrollment.state !== 'active') fail(403, 'Runner is not active');
  }
  const body = await readJson(req, MAX_BODY);
  if (action === 'join') {
    fields(body, ['token']);
    return hub.join(identity, body.token);
  }
  if (action === 'claim' && body?.reviewProfile !== undefined) {
    fields(body, ['reviewProfile']);
    return hub.claim(identity, body.reviewProfile);
  }
  if (action === 'status' || action === 'claim') {
    fields(body, []);
    return hub[action](identity);
  }
  fields(body, action === 'start' ? ['workId', 'attemptId'] : ['workId', 'attemptId', 'result']);
  if (!validId(body.workId) || !validId(body.attemptId)) fail(400, 'Invalid assignment identifiers');
  if (action === 'start') return hub.start(identity, body.workId, body.attemptId);
  return hub.result(identity, body.workId, body.attemptId, body.result);
}

export function createRunnerServer(hub, { key, cert }) {
  return createServer({
    key, cert, minVersion: 'TLSv1.3', secureOptions: constants.SSL_OP_NO_TICKET,
    requestCert: true,
    // TLS proves possession. The application pins the presented certificate per Runner.
    rejectUnauthorized: false,
    headersTimeout: 10000, requestTimeout: 15000, connectionsCheckingInterval: 1000,
  }, async (req, res) => {
    let status = 200;
    let payload;
    try {
      payload = await handle(hub, req);
    } catch (error) {
      status = error.status || 500;
      payload = { error: status === 500 ? 'Pilot Hub storage or server error' : error.message };
      if (status === 409 && error.receipt) payload.receipt = error.receipt;
    }
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.end(JSON.stringify(payload));
  });
}

export function httpsEndpoint(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    fail(400, 'Expected HTTPS origin without credentials, path or query');
  }
  return url;
}

export function runnerRequest(config, action, body = {}, agent = false) {
  if (!config.ca) fail(400, 'A pinned CA or server certificate is required');
  return requestRunner(httpsEndpoint(config.url), {
    minVersion: 'TLSv1.3', ca: config.ca, cert: config.cert, key: config.key,
  }, agent, action, body);
}

export function createRunnerClient({ url, ca, cert, key }) {
  if (!ca) fail(400, 'A pinned CA or server certificate is required');
  const endpoint = httpsEndpoint(url);
  let tlsOptions;
  return (action, body = {}) => {
    // Initialize on the request path so TLS setup errors follow the same retry policy.
    // The caller owns an immutable identity. HTTPS still authenticates each new socket.
    try {
      tlsOptions ??= { secureContext: createSecureContext({ minVersion: 'TLSv1.3', ca, cert, key }) };
    } catch (error) {
      return Promise.reject(error);
    }
    return requestRunner(endpoint, tlsOptions, false, action, body);
  };
}

function requestRunner(endpoint, tlsOptions, agent, action, body) {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(new URL(PREFIX + action, endpoint), {
      ...tlsOptions, method: 'POST', agent, rejectUnauthorized: true,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      signal: AbortSignal.timeout(20000),
    }, async (res) => {
      try {
        const limit = action === 'claim' && body.reviewProfile === REVIEW_PROFILE ? MAX_TEXT_BYTES * 2 + 4096 : 4096;
        const data = await readJson(res, limit);
        if (action === 'result' && res.statusCode === 409 && data?.receipt) {
          throw Object.assign(new Error(data.error || 'Runner request rejected'), { status: 409, receipt: data.receipt });
        }
        if (res.statusCode !== 200) fail(res.statusCode, data.error || 'Runner request rejected');
        resolve(data);
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(payload);
  });
}
