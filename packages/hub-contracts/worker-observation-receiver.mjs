import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createWorkerObservation } from './worker-observation.mjs';

const membershipKeys = ['taskId', 'attemptId', 'runId', 'fence'];

// A host-only transport adapter for one registered launch. Entry points must
// pass their authenticated connection handles, not a JSON/header identity.
// The existing Hub lease/enrollment authority must be consulted by the
// synchronous authorizeConnection callback on every issue and receipt.
export function createWorkerObservationReceiver(launch, {
  staleAfterMs, challengeTtlMs, authorizeConnection, now = () => performance.now(),
}) {
  if (!Number.isFinite(challengeTtlMs) || challengeTtlMs <= 0 ||
      challengeTtlMs > staleAfterMs || typeof authorizeConnection !== 'function' || typeof now !== 'function') {
    throw new TypeError('Invalid observation receiver policy');
  }
  let lastTime = 0;
  function time() {
    const result = now();
    if (!Number.isFinite(result) || result < lastTime) throw new RangeError('Invalid receipt clock');
    lastTime = result;
    return result;
  }
  const observer = createWorkerObservation(launch, { staleAfterMs, now: time });
  const membership = Object.freeze(Object.fromEntries(membershipKeys.map(key => [key, launch[key]])));
  let active = null;
  let grant = null;
  function authorized(connection) {
    return connection !== null && typeof connection === 'object' &&
      authorizeConnection(connection, membership) === true;
  }
  function bindConnection(connection) {
    try {
      if (!authorized(connection) || observer.read().status === 'finished') return false;
      if (active !== connection) { active = connection; grant = null; }
      return true;
    } catch { return false; }
  }
  function issueChallenge(connection) {
    try {
      if (active !== connection || !authorized(connection) || observer.read().status === 'finished') return null;
      const expiresAt = time() + challengeTtlMs;
      if (!Number.isFinite(expiresAt)) return null;
      grant = { nonce: randomBytes(16).toString('hex'), expiresAt };
      return grant.nonce;
    } catch { return null; }
  }
  function receive(connection, nonce, event) {
    try {
      if (active !== connection || !authorized(connection) || grant === null ||
          typeof nonce !== 'string' || nonce !== grant.nonce || time() >= grant.expiresAt ||
          event === null || typeof event !== 'object' ||
          !membershipKeys.every(key => event[key] === membership[key])) return null;
      grant = null;
      return observer.observe(event);
    } catch { return null; }
  }

  return Object.freeze({ bindConnection, issueChallenge, receive, read: observer.read });
}
