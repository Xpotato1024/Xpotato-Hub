import { fail, fields, validCertificateFingerprint, validId } from '../local-runner/protocol.mjs';
import { createOwnerWebAuthnVerifier } from './owner-webauthn.mjs';

const path = '/api/local/owner-enrollment/';
const targetFields = ['caseId', 'queueId', 'runner', 'fingerprint'];
const maxBody = 512;

async function readTarget(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) fail(413, '入力が大きすぎます');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    fail(400, '入力が不正です');
  }
  fields(body, targetFields);
  if (!validId(body.caseId) || !validId(body.queueId) || !validId(body.runner) ||
      !validCertificateFingerprint(body.fingerprint)) fail(400, '登録対象が不正です');
  return Object.freeze(body);
}

// Staged handler for the deployment's private owner ingress. The ingress must
// supply a request-bound context created by server code after ingress and owner
// verification. The verifier synchronously checks that context and the current
// operation-specific consent for this case, and chooses the independent device
// binding and peer evidence. The case ID and fingerprint in JSON are selectors.
// The issuing queue reserves runner names permanently and pins the certificate.
// Its pending/active/revoked transitions prevent duplicate state changes.
export function createOwnerEnrollmentHandler({
  queue, origin, issuer, verifyPrivateOwnerCase, preparePrivateOwnerCase,
} = {}) {
  if (typeof queue?.createOwnerEnrollmentService !== 'function' ||
      typeof verifyPrivateOwnerCase !== 'function' || typeof issuer !== 'string' || !issuer.trim() ||
      (preparePrivateOwnerCase !== undefined && typeof preparePrivateOwnerCase !== 'function') ||
      typeof origin !== 'string') throw new TypeError('Private owner enrollment ingress is required');
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin) throw new TypeError('Expected an HTTPS origin');

  const service = queue.createOwnerEnrollmentService(({ context, target }, binding, now) => {
    if (target.queueId !== binding.queueId) return;
    const selected = Object.freeze({ ...binding, issuer, caseId: target.caseId });
    const proof = verifyPrivateOwnerCase(context, selected, now);
    if (proof instanceof Promise) {
      void proof.catch(() => {});
      return;
    }
    if (proof?.issuer !== issuer || proof.action !== binding.action || proof.caseId !== target.caseId) return;
    return proof;
  });

  return async function handleOwnerEnrollment(req, context) {
    const action = req.url === path + 'approve' ? 'approve' : req.url === path + 'revoke' ? 'revoke' : null;
    if (!action) fail(404, '見つかりません');
    if (req.method !== 'POST') fail(405, '不正なmethod');
    const { origin: origins, 'content-type': contentTypes, 'sec-fetch-site': fetchSites } = req.headersDistinct;
    if (origins?.length !== 1 || origins[0] !== origin || contentTypes?.length !== 1 ||
        contentTypes[0] !== 'application/json' ||
        (fetchSites && (fetchSites.length !== 1 || fetchSites[0] !== 'same-origin'))) {
      fail(403, '同一originの操作のみ許可');
    }
    if (context == null) fail(403, '所有者を確認できません');
    const target = await readTarget(req);
    if (preparePrivateOwnerCase) await preparePrivateOwnerCase(context, action, target);
    return service[action]({ context, target }, target.runner, target.fingerprint);
  };
}

// Trusted setup supplies the registration verifier from the same package or
// bundle used for assertions. Only pass browser to the HTTPS ingress.
export function openFirstOwnerRegistration(queue, {
  origin, rpID, issuer, verifyRegistrationResponse, readVerifiedInstalledStartupSession,
} = {}) {
  if (typeof queue?.openOwnerPasskeyStore !== 'function' || typeof verifyRegistrationResponse !== 'function') {
    throw new TypeError('Private first-owner registration deployment is required');
  }
  const { store } = queue.openOwnerPasskeyStore();
  return store.createFirstOwnerRegistration({
    origin, rpID, issuer, verifyRegistrationResponse, readVerifiedInstalledStartupSession,
  });
}

// Private deployments supply their verified queue, the official WebAuthn
// verifier, and synchronous readers for current owner access and independent consent.
export function openOwnerEnrollmentCeremony(queue, {
  origin, rpID, issuer, ownerCredentialIds, verifyAuthenticationResponse, verifyOwnerAccess, readVerifiedCase,
} = {}) {
  if (typeof queue?.openOwnerPasskeyStore !== 'function' || typeof queue.createOwnerEnrollmentService !== 'function' ||
      typeof verifyAuthenticationResponse !== 'function' || typeof verifyOwnerAccess !== 'function' ||
      typeof readVerifiedCase !== 'function') {
    throw new TypeError('Private owner enrollment deployment is required');
  }
  const { queueId, store, clock } = queue.openOwnerPasskeyStore();
  const verifier = createOwnerWebAuthnVerifier({
    origin, rpID, issuer, ownerCredentialIds, verifyAuthenticationResponse, store, clock,
  });
  const allowed = new Set(ownerCredentialIds);
  const handoff = new WeakMap();

  function select(action, target) {
    if (target?.queueId !== queueId || (action !== 'approve' && action !== 'revoke') ||
        !validId(target.caseId) || !validId(target.runner) || !validCertificateFingerprint(target.fingerprint)) return;
    return Object.freeze({
      issuer, action, caseId: target.caseId, queueId, runner: target.runner,
      fingerprint: target.fingerprint,
    });
  }

  function scope(binding, credentialId) {
    return Object.freeze({ ...binding, origin, rpID, credentialId });
  }

  function currentCase(ownerContext, binding, credentialId, now) {
    if (!binding || ownerContext == null || !allowed.has(credentialId) ||
        !Number.isSafeInteger(now) || now < 0 ||
        verifyOwnerAccess(ownerContext, scope(binding, credentialId), now) !== true) return;
    const evidence = readVerifiedCase(binding, now);
    if (!evidence || !Object.keys(binding).every(key => evidence[key] === binding[key]) ||
        !Number.isSafeInteger(evidence.expiresAt) || now >= evidence.expiresAt ||
        (evidence.targetBinding != null && typeof evidence.targetBinding !== 'string')) return;

    if (binding.action === 'approve') {
      const { peer } = evidence;
      if (peer?.fingerprint !== binding.fingerprint ||
          !Number.isSafeInteger(peer.validFrom) || !Number.isSafeInteger(peer.validTo) ||
          now < peer.validFrom || now >= peer.validTo) return;
    }
    return { targetBinding: evidence.targetBinding, peer: evidence.peer, expiresAt: evidence.expiresAt };
  }

  function issue(ownerContext, action, target, credentialId) {
    const binding = select(action, target);
    const evidence = currentCase(ownerContext, binding, credentialId, clock());
    if (!evidence) fail(403, '所有者と登録対象を確認できません');
    const challenge = store.issueForVerifiedCase(scope(binding, credentialId), evidence.expiresAt);
    if (!challenge) fail(403, '所有者と登録対象を確認できません');
    return {
      challengeId: challenge.id, expiresAt: challenge.expiresAt,
      publicKey: {
        challenge: challenge.value, rpId: rpID,
        allowCredentials: [{ type: 'public-key', id: credentialId }],
        userVerification: 'required',
      },
    };
  }

  const handle = createOwnerEnrollmentHandler({
    queue, origin, issuer,
    async preparePrivateOwnerCase(context, action, target) {
      const binding = select(action, target);
      const { ownerContext, assertion } = context;
      const { challengeId, response } = assertion ?? {};
      const credentialId = response?.id;
      if (!currentCase(ownerContext, binding, credentialId, clock())) fail(403, '所有者と登録対象を確認できません');
      const reference = await verifier.verify({ binding, challengeId, response });
      if (!reference) fail(403, '所有者と登録対象を確認できません');
      handoff.set(context, { reference, credentialId, challengeId });
    },
    verifyPrivateOwnerCase(context, binding, now) {
      // This callback runs inside the queue's enrollment transaction.
      const issued = handoff.get(context);
      if (!issued) return;
      handoff.delete(context);
      const evidence = currentCase(context.ownerContext, binding, issued.credentialId, now);
      if (!evidence || !store.isConsumedChallengeCurrent({
        ...scope(binding, issued.credentialId), challengeId: issued.challengeId,
      })) return;
      const expiresAt = verifier.consumeProof(issued.reference, binding, now);
      if (expiresAt === undefined) return;
      return { ...binding, ...evidence, expiresAt: Math.min(expiresAt, evidence.expiresAt) };
    },
  });

  return Object.freeze({
    issue,
    handle: (req, ownerContext, assertion) => handle(req, Object.freeze({ ownerContext, assertion })),
  });
}
