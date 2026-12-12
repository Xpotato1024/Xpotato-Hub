import { constants, createHash } from 'node:crypto';
import { createServer, request } from 'node:https';
import { createSecureContext } from 'node:tls';
import { fail, fields, MAX_BODY, PREFIX, validId } from './protocol.mjs';
import { MAX_TEXT_BYTES, REVIEW_PROFILE } from './document-review.mjs';
import { CORRECTION_PROFILE, GIT_PROFILE } from './git-contract.mjs';
import { hostMemoryTask } from './host-memory-task.mjs';
import { createObservationChannel, observationBodyLimit } from './observation-transport.mjs';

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

async function handle(hub, req, enableCorrections, observation) {
  if (req.method !== 'POST' || !req.url.startsWith(PREFIX)) fail(404, 'Runner route not found');
  const action = req.url.slice(PREFIX.length);
  const isObservation = action === 'observation' && observation !== null;
  if (!isObservation && !['join', 'status', 'claim', 'start', 'result', 'host-memory-opt-in'].includes(action)) {
    fail(404, 'Runner route not found');
  }
  const identity = getIdentity(req.socket);
  const correctionEnabled = enableCorrections && req.socket.localAddress === '127.0.0.1'
    && req.socket.remoteAddress === '127.0.0.1';
  if (req.headers.origin || req.headers['content-type'] !== 'application/json') fail(415, 'Expected Runner JSON request');
  if (action !== 'join') {
    const enrollment = hub.status(identity);
    if (action !== 'status' && enrollment.state !== 'active') fail(403, 'Runner is not active');
  }
  const body = await readJson(req, isObservation ? observationBodyLimit : MAX_BODY);
  if (isObservation) return observation(identity, req.socket, body);
  if (action === 'join') {
    fields(body, ['token']);
    return hub.join(identity, body.token);
  }
  if (action === 'host-memory-opt-in' || (action === 'claim' && body?.hostMemoryProfile !== undefined)) {
    fields(body, ['hostMemoryProfile']);
    if (body.hostMemoryProfile !== hostMemoryTask.wireProfile) {
      fail(400, '未対応のメモリ採取プロファイルです');
    }
    if (action === 'host-memory-opt-in') {
      return hub.setHostMemoryCapability(identity);
    }
    return hub.claim(identity, undefined, undefined, undefined, body.hostMemoryProfile);
  }


  if (action === 'claim' && body?.correctionProfile !== undefined) {
    fields(body, ['correctionProfile']);
    if (body.correctionProfile !== CORRECTION_PROFILE) fail(400, 'Unknown correction profile');
    if (!correctionEnabled) fail(403, 'Local corrections are disabled');
    return hub.claim(identity, undefined, undefined, CORRECTION_PROFILE);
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
  if (/^handoff-[a-f0-9]{56}$/u.test(body.workId) && hub.isLegacyNonGitWork?.(body.workId) !== true) {
    fail(403, 'Registered Git work requires its fixed listener');
  }
  if (action === 'start') return hub.start(identity, body.workId, body.attemptId, correctionEnabled);
  return hub.result(identity, body.workId, body.attemptId, body.result, correctionEnabled);
}

async function handleFixedGit(hub, req, observation) {
  if (req.method !== 'POST' || !req.url.startsWith(PREFIX)) fail(404, 'Runner route not found');
  const action = req.url.slice(PREFIX.length);
  if (!['claim', 'start', 'result', 'observation'].includes(action)) fail(404, 'Runner route not found');
  const identity = getIdentity(req.socket);
  await hub.requireFixedEnrollment(identity);
  if (req.headers.origin || req.headers['content-type'] !== 'application/json') fail(415, 'Expected Runner JSON request');
  const body = await readJson(req, action === 'observation' ? observationBodyLimit : MAX_BODY);
  if (action === 'observation') return observation(identity, req.socket, body);
  if (action === 'claim') {
    fields(body, ['gitProfile']);
    if (body.gitProfile !== GIT_PROFILE) fail(403, 'Only registered Git work is available here');
    return hub.claimRegistered(identity);
  }
  fields(body, action === 'start' ? ['workId', 'attemptId'] : ['workId', 'attemptId', 'result']);
  if (!validId(body.workId) || !validId(body.attemptId)) fail(400, 'Invalid assignment identifiers');
  if (action === 'start') return hub.startRegistered(identity, body.workId, body.attemptId);
  return hub.resultRegistered(identity, body.workId, body.attemptId, body.result);
}

export function createFixedGitRunnerServer(hub, tls, withObservationReceiver) {
  if (![hub?.requireFixedEnrollment, hub?.claimRegistered, hub?.startRegistered, hub?.resultRegistered, withObservationReceiver].every(
    fn => typeof fn === 'function')) throw new TypeError('Exact registered Git transport adapters required');
  const observation = createObservationChannel(withObservationReceiver);
  return buildRunnerServer(tls, observation, req => handleFixedGit(hub, req, observation));
}

export function createRunnerServer(hub, tls, { enableCorrections = false, resolveObservationReceiver, withObservationReceiver } = {}) {
  if (resolveObservationReceiver !== undefined && withObservationReceiver !== undefined) {
    throw new TypeError('Only one observation receiver guard may be configured');
  }
  const guard = withObservationReceiver ??
    (resolveObservationReceiver === undefined ? null :
      (identity, binding, accept) => accept(resolveObservationReceiver(identity, binding)));
  const observation = guard === null ? null : createObservationChannel(guard);
  return buildRunnerServer(tls, observation, req => handle(hub, req, enableCorrections === true, observation));
}

function buildRunnerServer({ key, cert }, observation, dispatch) {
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
      payload = await dispatch(req);
    } catch (error) {
      status = error.status || 500;
      payload = { error: status === 500 ? 'Pilot Hub storage or server error' : error.message };
      if (status === 409 && error.receipt) payload.receipt = error.receipt;
    }
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: status === 200 && observation !== null && req.url === PREFIX + 'observation' ? 'keep-alive' : 'close',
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

const runnerTlsContexts = new WeakMap();

function runnerTlsOptions(config, origin, agent) {
  const { ca, cert, key } = config;
  const options = { minVersion: 'TLSv1.3', ca, cert, key };
  const credentials = [ca, cert, key];
  if (agent !== false || !credentials.every(value => typeof value === 'string' || Buffer.isBuffer(value))) {
    runnerTlsContexts.delete(config);
    return options;
  }

  // Check the current PEM bytes, including in-place Buffer changes, without holding a copy.
  const hash = createHash('sha256');
  for (const value of credentials) hash.update(`${Buffer.byteLength(value)}:`).update(value);
  const digest = hash.digest('hex');
  const cached = runnerTlsContexts.get(config);
  if (cached?.origin === origin && cached.digest === digest) return { secureContext: cached.secureContext };

  runnerTlsContexts.delete(config);
  const secureContext = createSecureContext(options);
  runnerTlsContexts.set(config, { origin, digest, secureContext });
  return { secureContext };
}

export function runnerRequest(config, action, body = {}, agent = false) {
  if (!config.ca) {
    runnerTlsContexts.delete(config);
    fail(400, 'A pinned CA or server certificate is required');
  }
  const endpoint = httpsEndpoint(config.url);
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(new URL(PREFIX + action, endpoint), {
      ...runnerTlsOptions(config, endpoint.origin, agent),
      method: 'POST', agent, rejectUnauthorized: true,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      signal: AbortSignal.timeout(20000),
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
