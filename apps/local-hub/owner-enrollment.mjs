import { fail, fields, validCertificateFingerprint, validId } from '../local-runner/protocol.mjs';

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
export function createOwnerEnrollmentHandler({ queue, origin, issuer, verifyPrivateOwnerCase } = {}) {
  if (typeof queue?.createOwnerEnrollmentService !== 'function' ||
      typeof verifyPrivateOwnerCase !== 'function' || typeof issuer !== 'string' || !issuer.trim() ||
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
    return service[action]({ context, target }, target.runner, target.fingerprint);
  };
}
