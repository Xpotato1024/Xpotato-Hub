import { randomUUID } from 'node:crypto';
import { validCertificateFingerprint, validId } from '../local-runner/protocol.mjs';

const bindingKeys = ['issuer', 'action', 'caseId', 'queueId', 'runner', 'fingerprint'];
const sameBinding = (a, b) => bindingKeys.every(key => a[key] === b[key]);
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const isCounter = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const isBase64url = value => typeof value === 'string' && /^[A-Za-z0-9_-]+$/u.test(value);

// Inject verifyAuthenticationResponse from @simplewebauthn/server (14.2.0 candidate).
// The private ingress supplies the binding from its independently verified case.
// The trusted store reads pre-enrolled, active credentials scoped to issuer/origin/RP ID.
// It issues unique, random WebAuthn challenges for exact bindings with finite expiry.
// consume must atomically compare scope, challenge, expiry (using its current clock),
// active credential version and counter, then spend the challenge and persist the
// new counter. It returns true only on commit and never reissues a spent challenge.
export function createOwnerWebAuthnVerifier({
  origin, rpID, issuer, ownerCredentialIds, verifyAuthenticationResponse, store, clock = Date.now,
} = {}) {
  if (typeof origin !== 'string') throw new TypeError('Expected an HTTPS origin');
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin) throw new TypeError('Expected an HTTPS origin');
  if (typeof rpID !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(rpID) ||
      (url.hostname !== rpID && !url.hostname.endsWith('.' + rpID))) throw new TypeError('Invalid RP ID');
  if (typeof issuer !== 'string' || !issuer.trim() || !Array.isArray(ownerCredentialIds) ||
      ownerCredentialIds.length === 0 || !ownerCredentialIds.every(isBase64url) ||
      typeof verifyAuthenticationResponse !== 'function' || typeof store?.read !== 'function' ||
      typeof store?.consume !== 'function' || typeof clock !== 'function') {
    throw new TypeError('Owner WebAuthn configuration is required');
  }

  const allowed = new Set(ownerCredentialIds);
  const proofs = new WeakMap();

  async function verify({ binding, challengeId, response } = {}) {
    try {
      if (binding?.issuer !== issuer || !['approve', 'revoke'].includes(binding.action) ||
          !validId(binding.caseId) || !validId(binding.queueId) || !validId(binding.runner) ||
          !validCertificateFingerprint(binding.fingerprint) || !validId(challengeId)) return;
      const credentialId = response?.id;
      if (!allowed.has(credentialId)) return;
      const selected = Object.freeze({
        issuer, action: binding.action, caseId: binding.caseId, queueId: binding.queueId,
        runner: binding.runner, fingerprint: binding.fingerprint,
      });
      const scope = Object.freeze({ ...selected, origin, rpID, challengeId, credentialId });
      const record = await store.read(scope);
      const challenge = record?.challenge;
      const enrolled = record?.credential;
      if (!challenge || !sameBinding(challenge, selected) || challenge.origin !== origin ||
          challenge.rpID !== rpID || challenge.id !== challengeId) return;
      const { value, expiresAt } = challenge;
      const now = clock();
      if (!isBase64url(value) || value.length < 22 || !isTime(expiresAt) || !isTime(now) || now >= expiresAt ||
          enrolled?.id !== credentialId || typeof enrolled.version !== 'string' || !enrolled.version ||
          !(enrolled.publicKey instanceof Uint8Array) || !enrolled.publicKey.length ||
          !isCounter(enrolled.counter)) return;
      const { counter, version } = enrolled;

      const result = await verifyAuthenticationResponse({
        response,
        expectedChallenge: value,
        expectedOrigin: origin,
        expectedRPID: rpID,
        expectedType: 'webauthn.get',
        requireUserVerification: true,
        credential: { id: credentialId, publicKey: new Uint8Array(enrolled.publicKey), counter },
      });
      const info = result?.authenticationInfo;
      if (result?.verified !== true || info?.userVerified !== true || info.credentialID !== credentialId ||
          info.origin !== origin || info.rpID !== rpID || !isCounter(info.newCounter) ||
          (info.newCounter <= counter && (counter !== 0 || info.newCounter !== 0))) return;

      if (await store.consume({
        scope, expectedChallenge: value, expiresAt, credentialVersion: version, counter, newCounter: info.newCounter,
      }) !== true) return;

      const reference = Object.freeze({ proofRef: randomUUID() });
      proofs.set(reference, { binding: selected, expiresAt });
      return reference;
    } catch {
      return undefined;
    }
  }

  // For the future synchronous enrollment callback. The reference is an
  // in-process capability, and the callback still needs current consent and
  // independent target and peer evidence. Its result is the proof's expiry.
  function consumeProof(reference, binding, now) {
    const proof = proofs.get(reference);
    if (!proof || !binding || !isTime(now) || !sameBinding(binding, proof.binding)) return;
    proofs.delete(reference);
    if (now < proof.expiresAt) return proof.expiresAt;
  }

  return Object.freeze({ verify, consumeProof });
}
