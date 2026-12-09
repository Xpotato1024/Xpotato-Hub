import { randomBytes } from 'node:crypto';
import { isOwnerBootstrapChallengeCurrent } from '../../packages/hub-contracts/owner-bootstrap.mjs';
import { OWNER_CONSENT_NONCE_BYTES } from '../../packages/hub-contracts/owner-consent-wire.mjs';

/**
 * Bind a consent receipt to a process-local target and startup session.
 * The caller establishes the provenance of the frozen target and the startup
 * reader. The synchronous reader returns the same frozen { id, signal } object
 * while that startup session is active. Identity checks rely on that provenance.
 * The transport adapter verifies proof and returns the bound
 * { nonce, target, session, expiresAt, accepted }. The caller supplies the
 * authoritative absolute expiry to issue.
 * On accepted receipt, authorize receives the bound target and session.
 * The authorization action must revalidate that scope in its own transaction.
 * The trusted authorize callback returns true only after committing the receipt.
 */
export function createOwnerConsentSession({
  target, readVerifiedStartupSession, verifyTransportProof, authorize,
  clock = Date.now,
} = {}) {
  if (target === null || typeof target !== 'object' || !Object.isFrozen(target) ||
      typeof readVerifiedStartupSession !== 'function' || typeof verifyTransportProof !== 'function' ||
      typeof authorize !== 'function' ||
      typeof clock !== 'function') {
    throw new TypeError('Owner consent session requires trusted dependencies');
  }

  const session = readVerifiedStartupSession();
  if (session === null || typeof session !== 'object' || !Object.isFrozen(session) ||
      typeof session.id !== 'string' || session.id.length === 0 ||
      !(session.signal instanceof globalThis.AbortSignal) || session.signal.aborted) {
    throw new TypeError('Owner consent requires an active verified startup session');
  }

  let pending;
  let stopped = false;

  function stop() {
    stopped = true;
    pending = undefined;
    session.signal.removeEventListener('abort', stop);
  }

  function isActive() {
    if (stopped) return false;
    try {
      if (readVerifiedStartupSession() === session && !session.signal.aborted && !stopped) return true;
    } catch {
      stop();
      return false;
    }
    stop();
    return false;
  }

  session.signal.addEventListener('abort', stop, { once: true });

  function issue(expiresAt) {
    const previous = pending;
    const now = clock();
    if (!isOwnerBootstrapChallengeCurrent(expiresAt, now) ||
        (previous && isOwnerBootstrapChallengeCurrent(previous.expiresAt, now)) ||
        !isActive() || pending !== previous) return undefined;
    pending = Object.freeze({
      nonce: randomBytes(OWNER_CONSENT_NONCE_BYTES).toString('base64url'),
      expiresAt,
    });
    return pending;
  }

  function cancel(nonce) {
    if (!pending || pending.nonce !== nonce) return false;
    pending = undefined;
    return true;
  }

  async function redeem(proof) {
    const receipt = pending;
    if (proof === null || proof === undefined || !receipt ||
        !isOwnerBootstrapChallengeCurrent(receipt.expiresAt, clock()) || !isActive()) return false;

    let accepted;
    try {
      const verified = await verifyTransportProof(proof);
      if (verified === null || typeof verified !== 'object') return false;
      const {
        nonce, expiresAt, target: verifiedTarget, session: verifiedSession, accepted: decision,
      } = verified;
      if (nonce !== receipt.nonce || expiresAt !== receipt.expiresAt ||
          verifiedTarget !== target || verifiedSession !== session) return false;
      if (typeof decision !== 'boolean') return false;
      accepted = decision;
    } catch {
      return false;
    }

    if (!isOwnerBootstrapChallengeCurrent(receipt.expiresAt, clock()) ||
        !isActive() || pending !== receipt) return false;
    pending = undefined;
    if (accepted !== true) return false;

    try {
      return (await authorize({ target, session })) === true;
    } catch {
      return false;
    }
  }

  return Object.freeze({ issue, cancel, redeem, stop });
}
