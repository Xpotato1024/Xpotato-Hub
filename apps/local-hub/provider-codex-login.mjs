import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { deviceUrl } from '../local-runner/codex-device-login.mjs';
import { fail, fields } from '../local-runner/protocol.mjs';
import { codexLoginCode, codexLoginLifetime, codexLoginLease } from '../local-runner/provider-codex-login-contract.mjs';

export const codexLoginPath = '/api/local/provider-login/codex/';
const targetFields = ['runnerId', 'endpointId', 'profileId'];
const terminal = new Set(['completed', 'already-signed-in', 'auth-required', 'unavailable', 'failed', 'expired']);

export function createCodexOwnerVerifier(key) {
  if (!/^[a-f0-9]{64}$/u.test(key ?? '')) return;
  const digest = value => createHash('sha256').update(value).digest();
  const expected = digest('Bearer ' + key);
  return req => {
    const values = req.headersDistinct.authorization;
    return values?.length === 1 && timingSafeEqual(expected, digest(values[0]));
  };
}

export async function handleCodexLogin(req, action, login, origin, verifyOwner) {
  if (!login || !['start', 'status'].includes(action)) fail(404, '見つかりません');
  if (req.method !== 'POST') fail(405, '不正なmethod');
  const { origin: origins, 'content-type': contentTypes, 'sec-fetch-site': fetchSites } = req.headersDistinct;
  if (origins?.length !== 1 || origins[0] !== origin || contentTypes?.length !== 1 || contentTypes[0] !== 'application/json' ||
      (fetchSites && (fetchSites.length !== 1 || fetchSites[0] !== 'same-origin'))) fail(403, '同一originの操作のみ許可');
  if (await verifyOwner?.(req) !== true) fail(401, '所有者を確認できません');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 512) fail(413, '入力が大きすぎます');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    fail(400, '入力が不正です');
  }
  fields(body, targetFields);
  return login.owner(action, body);
}

export function createCodexLogin({
  target, executionIdentity, codexHome, authorize, isRegistered, issueIntent, claimIntent, clock = Date.now,
}) {
  let attempt;
  let readyUntil = 0;
  const profileToken = randomUUID();
  let timer;
  let closed = false;

  function clear() {
    clearTimeout(timer);
    attempt = undefined;
  }

  function purge(grantDeadline = Infinity) {
    if (attempt && (attempt.deadline <= clock() || attempt.lease <= clock() ||
        (attempt.state === 'waiting' && grantDeadline < attempt.expiresAt))) clear();
  }

  function scheduleExpiry() {
    clearTimeout(timer);
    timer = setTimeout(purge, Math.max(1, Math.min(attempt.deadline, attempt.lease) - clock()));
    timer.unref();
  }

  function snapshot() {
    if (!attempt) return { state: 'idle' };
    return attempt.state === 'waiting'
      ? { state: 'waiting', code: attempt.code, expiresAt: attempt.expiresAt, verificationUrl: deviceUrl }
      : { state: attempt.state };
  }

  async function available() {
    return !closed && readyUntil > clock() && await authorize() > clock() && readyUntil > clock() && !closed;
  }

  async function owner(action, selected) {
    if (!targetFields.every(field => selected[field] === target[field])) fail(403, '対象の Runner を確認できません');
    const deadline = await authorize();
    purge(deadline);
    if (closed || !(deadline > clock()) || (attempt?.peer && !isRegistered(attempt.peer))) {
      clear();
      fail(403, '対象の Runner の承認を確認できません');
    }
    if (!attempt && readyUntil <= clock()) fail(403, 'Codex ログインを利用できません');
    if (action === 'start' && (!attempt || terminal.has(attempt.state))) {
      if (readyUntil <= clock() || !issueIntent(deadline)) fail(409, 'Codex ログインの承認を発行できません');
      attempt = { id: randomUUID(), state: 'queued', deadline: Math.min(deadline, clock() + codexLoginLifetime),
        lease: clock() + codexLoginLease };
      scheduleExpiry();
    }
    return snapshot();
  }

  async function runner(peer, body) {
    purge();
    const pending = attempt;
    function deny(registered = false) {
      if (registered) readyUntil = 0;
      if (pending === attempt && pending && (registered || pending.peer?.fingerprint === peer.fingerprint)) clear();
      fail(403, 'Runner is not authorized');
    }
    if (!isRegistered(peer)) deny();
    const hasReport = Object.hasOwn(body ?? {}, 'attemptId');
    if (!hasReport) {
      if (!['probe', 'ready', 'unavailable'].includes(body?.state)) fail(400, 'Invalid login readiness state');
      fields(body, body.state === 'probe' ? ['state'] : ['state', 'profileToken']);
      if (body.state !== 'probe' && body.profileToken !== profileToken) fail(409, 'Login profile changed');
      if (body.state === 'unavailable') {
        readyUntil = 0;
        return {};
      }
    }
    const deadline = await authorize();
    purge(deadline);
    if (closed || !isRegistered(peer) || !(deadline > clock())) deny(true);
    if (!hasReport) {
      if (body.state === 'probe') return { profileId: target.profileId, executionIdentity, codexHome, profileToken };
      readyUntil = clock() + codexLoginLease;
      if (pending !== attempt || attempt?.state !== 'queued') return {};
      if (!claimIntent(peer)) {
        clear();
        return {};
      }
      attempt.peer = peer;
      attempt.state = 'starting';
      attempt.lease = clock() + codexLoginLease;
      attempt.deadline = Math.min(attempt.deadline, deadline, peer.validTo);
      scheduleExpiry();
      return { attemptId: attempt.id, deadline: attempt.deadline };
    }
    if (!attempt?.peer || body.attemptId !== attempt.id || peer.fingerprint !== attempt.peer.fingerprint ||
        terminal.has(attempt.state)) fail(409, 'No current login attempt');
    const { state } = body;
    fields(body, state === 'waiting' ? ['attemptId', 'state', 'code', 'expiresAt'] : ['attemptId', 'state']);
    const transition = state === 'starting' ? attempt.state === 'starting'
      : state === 'waiting' ? ['starting', 'waiting'].includes(attempt.state)
        : state === 'confirming' ? ['starting', 'waiting', 'confirming'].includes(attempt.state)
          : terminal.has(state);
    if (!transition) fail(409, 'Invalid login state');
    attempt.deadline = Math.min(attempt.deadline, deadline);
    if (state === 'waiting') {
      if (!codexLoginCode(body.code) || !Number.isSafeInteger(body.expiresAt) ||
          body.expiresAt <= clock() || body.expiresAt > attempt.deadline ||
          (attempt.state === 'waiting' && (body.code !== attempt.code || body.expiresAt !== attempt.expiresAt))) {
        fail(409, 'Invalid device challenge');
      }
      attempt.code = body.code;
      attempt.expiresAt = body.expiresAt;
      attempt.deadline = body.expiresAt;
    } else {
      delete attempt.code;
    }
    attempt.state = state;
    readyUntil = state === 'unavailable' ? 0 : clock() + codexLoginLease;
    attempt.lease = terminal.has(state) ? attempt.deadline : clock() + codexLoginLease;
    scheduleExpiry();
    return { accepted: true };
  }

  return { target, available, owner, runner, close() { closed = true; readyUntil = 0; clear(); } };
}
