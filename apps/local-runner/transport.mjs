import { constants } from 'node:crypto';
import { createServer, request } from 'node:https';
import { fail, fields, MAX_BODY, PREFIX, validId } from './protocol.mjs';
import { MAX_TEXT_BYTES, REVIEW_PROFILE } from './document-review.mjs';
import { CORRECTION_PROFILE, GIT_PROFILE } from './git-contract.mjs';
import { codexLoginAction } from './provider-codex-login-contract.mjs';
import { hostMemoryTask } from './host-memory-task.mjs';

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

async function handle(hub, req, { checkCorrection, checkReviewBridge, checkProviderRegistration, correctionOnly,
  syntheticCodexLoginTarget, codexLogin, providerObservation, providerOnly, registrationStatusOnly }, enrollmentOnly) {
  if (req.method !== 'POST' || !req.url.startsWith(PREFIX)) fail(404, 'Runner route not found');
  const action = req.url.slice(PREFIX.length);
  const loopback = req.socket.localAddress === '127.0.0.1' && req.socket.remoteAddress === '127.0.0.1';
  if (enrollmentOnly && (!loopback || (action !== 'join' && action !== 'status'))) {
    fail(404, 'Runner route not found');
  }
  const providerStatus = action === 'provider-registration-status';
  if (registrationStatusOnly && !providerStatus) fail(404, 'Runner route not found');
  const observation = action === 'provider-observation';
  const codexLoginClaim = action === 'codex-login-claim';
  const login = action === codexLoginAction;
  if (providerOnly && !providerStatus && !observation && !login) fail(404, 'Runner route not found');
  const hostMemoryOptIn = action === 'host-memory-opt-in';
  if (hostMemoryOptIn && correctionOnly) fail(404, 'Runner route not found');
  if (!providerStatus && !observation && !codexLoginClaim && !login && !hostMemoryOptIn && !['join', 'status', 'claim', 'start', 'result'].includes(action)) fail(404, 'Runner route not found');
  if (providerStatus && (!loopback || typeof checkProviderRegistration !== 'function')) fail(404, 'Runner route not found');
  if (observation && (!loopback || typeof providerObservation !== 'function')) fail(404, 'Runner route not found');
  if (codexLoginClaim && (!loopback || !syntheticCodexLoginTarget)) fail(404, 'Runner route not found');
  if (login && (!loopback || typeof codexLogin !== 'function')) fail(404, 'Runner route not found');
  const identity = getIdentity(req.socket);
  const correctionEnabled = loopback && typeof checkCorrection === 'function';
  const bridgeEnabled = loopback && typeof checkReviewBridge === 'function';
  if (req.headers.origin || req.headers['content-type'] !== 'application/json') fail(415, 'Expected Runner JSON request');
  if (login) return codexLogin(identity, await readJson(req, 512));
  if (observation) return providerObservation(identity, await readJson(req, 512));
  if (providerStatus) {
    fields(await readJson(req, MAX_BODY), []);
    return { registered: (await checkProviderRegistration(identity)) === true };
  }
  if (codexLoginClaim) {
    fields(await readJson(req, MAX_BODY), []);
    if (!hub.claimCodexLoginIntent(identity, syntheticCodexLoginTarget)) fail(403, 'Codex login intent unavailable');
    return { authorized: true };
  }
  if (action !== 'join') {
    const enrollment = hub.status(identity);
    if (action !== 'status' && enrollment.state !== 'active') fail(403, 'Runner is not active');
  }
  const body = await readJson(req, MAX_BODY);
  if (action === 'join') {
    fields(body, ['token']);
    return hub.join(identity, body.token);
  }
  if (hostMemoryOptIn) {
    fields(body, ['hostMemoryProfile']);
    if (body.hostMemoryProfile !== hostMemoryTask.wireProfile) fail(400, 'Unknown host memory profile');
    return hub.setHostMemoryCapability(identity);
  }
  if (action === 'claim' && body?.correctionProfile !== undefined) {
    fields(body, ['correctionProfile']);
    if (body.correctionProfile !== CORRECTION_PROFILE) fail(400, 'Unknown correction profile');
    if (!correctionEnabled && !bridgeEnabled) fail(403, 'Local corrections are disabled');
    return hub.claim(identity, undefined, undefined, CORRECTION_PROFILE, bridgeEnabled, correctionEnabled);
  }
  if (action === 'claim' && correctionOnly) fail(403, 'Expected the registered correction profile');
  if (action === 'claim' && body?.hostMemoryProfile !== undefined) {
    fields(body, ['hostMemoryProfile']);
    if (body.hostMemoryProfile !== hostMemoryTask.wireProfile) fail(400, 'Unknown host memory profile');
    return hub.claim(identity, undefined, undefined, undefined, false, false, hostMemoryTask.wireProfile);
  }
  if (action === 'claim' && body?.reviewProfile !== undefined) {
    fields(body, ['reviewProfile']);
    return hub.claim(identity, body.reviewProfile);
  }
  if (action === 'claim' && body?.gitProfile !== undefined) {
    fields(body, ['gitProfile']);
    if (body.gitProfile !== GIT_PROFILE) fail(400, 'Unknown Git preflight profile');
    return hub.claim(identity, undefined, body.gitProfile);
  }
  if (action === 'status' || action === 'claim') {
    fields(body, []);
    return hub[action](identity);
  }
  fields(body, action === 'start' ? ['workId', 'attemptId'] : ['workId', 'attemptId', 'result']);
  if (!validId(body.workId) || !validId(body.attemptId)) fail(400, 'Invalid assignment identifiers');
  const checkBridge = bridgeEnabled ? async release => {
    const fresh = await checkReviewBridge(release, body.workId, body.attemptId, hub.correctionQueueId());
    return typeof fresh === 'function' && !req.socket.destroyed ? now => !req.socket.destroyed && fresh(now) : null;
  } : undefined;
  if (action === 'start') {
    const check = correctionEnabled ? async (release) => {
      const matched = await checkCorrection(release);
      return matched === true && !req.socket.destroyed;
    } : undefined;
    return hub.start(identity, body.workId, body.attemptId, check, checkBridge, correctionOnly);
  }
  return hub.result(identity, body.workId, body.attemptId, body.result, correctionEnabled, checkBridge, correctionOnly);
}

export function createRunnerServer(hub, { key, cert }, options = {}) {
  const enrollmentOnly = options?.enrollmentOnly;
  if (enrollmentOnly !== undefined && typeof enrollmentOnly !== 'boolean') {
    throw new TypeError('enrollmentOnly must be a boolean');
  }
  if (enrollmentOnly && Reflect.ownKeys(options).some(key => key !== 'enrollmentOnly')) {
    throw new TypeError('enrollmentOnly cannot be combined with other Runner server options');
  }
  const routeOptions = enrollmentOnly ? {} : options;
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
      payload = await handle(hub, req, routeOptions, enrollmentOnly);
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

export function runnerRequest(config, action, body = {}, agent = false, signal) {
  if (!config.ca) fail(400, 'A pinned CA or server certificate is required');
  const endpoint = httpsEndpoint(config.url);
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(new URL(PREFIX + action, endpoint), {
      method: 'POST', agent, minVersion: 'TLSv1.3', rejectUnauthorized: true,
      ca: config.ca, cert: config.cert, key: config.key,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
    }, async (res) => {
      try {
        const limit = action === 'claim' && body.reviewProfile === REVIEW_PROFILE ? MAX_TEXT_BYTES * 2 + 4096 : 4096;
        const data = await readJson(res, limit);
        if ((action === 'start' || action === 'result') && res.statusCode === 409 && data?.receipt) {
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
