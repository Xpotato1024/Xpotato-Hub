import { X509Certificate } from 'node:crypto';
import { TLSSocket } from 'node:tls';
import { GIT_PROFILE, gitInput } from '../../local-runner/git-contract.mjs';
import { validId } from '../../local-runner/protocol.mjs';

const loopback = new Set(['127.0.0.1', '::ffff:127.0.0.1']);
const fpr = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u;
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{1,99}$/u.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0;
const within = (from, to, now) => [from, to, now].every(time) && from <= now && now < to;

function identity(cert) {
  return { fingerprint: cert.fingerprint256, validFrom: Date.parse(cert.validFrom), validTo: Date.parse(cert.validTo) };
}

// Host-only. readOwnerApproval returns the operator-confirmed standing record,
// not an MCP body, request header, environment variable or CLI argument.
// runnerCertificate is the enrolled public certificate, never a private key.
export function createFixedGitHostAuthority({ scope, readOwnerApproval, readGitEnrollment, clock = Date.now }) {
  if (scope?.action !== GIT_PROFILE || ![scope.projectId, scope.taskId, scope.orchestratorId,
    scope.ticketId, scope.approvalRef, scope.sourceRef].every(id) ||
    typeof scope.orchestratorFingerprint !== 'string' || !fpr.test(scope.orchestratorFingerprint) ||
    !validId(scope.runnerId) || typeof readOwnerApproval !== 'function' || typeof readGitEnrollment !== 'function')
    throw new TypeError('fixed project, task, and owner-confirmed auth lookups required');
  gitInput(scope.repoId, scope.expectedSha);
  const fixed = Object.freeze({ ...scope });
  const expectedRunner = Object.freeze(identity(new X509Certificate(fixed.runnerCertificate)));
  if (expectedRunner.fingerprint === fixed.orchestratorFingerprint) {
    throw new TypeError('orchestrator and Runner credentials must be distinct');
  }

  const selector = Object.freeze({ projectId: fixed.projectId, taskId: fixed.taskId, ticketId: fixed.ticketId });
  async function readStandingTicket(requested) {
    if (requested?.projectId !== selector.projectId || requested.taskId !== selector.taskId ||
        requested.ticketId !== selector.ticketId) return null;
    const approved = await readOwnerApproval(selector);
    const b = approved?.ticket?.binding;
    const now = clock();
    if (approved?.sourceRef !== fixed.sourceRef || !b ||
        b.projectId !== fixed.projectId || b.taskId !== fixed.taskId || b.ticketId !== fixed.ticketId ||
        b.actorId !== fixed.orchestratorId || b.approvalRef !== fixed.approvalRef ||
        b.profile !== GIT_PROFILE || b.runnerId !== fixed.runnerId ||
        b.fingerprint !== expectedRunner.fingerprint || b.repoId !== fixed.repoId ||
        b.expectedSha !== fixed.expectedSha ||
        !within(approved.notBeforeMs, approved.ticket.expiresAtMs, now) ||
        approved.intentRef !== b.intentRef || approved.planVersion !== b.planVersion) return null;
    return {
      ticket: { binding: { ...b }, expiresAtMs: approved.ticket.expiresAtMs },
      intentRef: approved.intentRef, planVersion: approved.planVersion,
      principal: principal(),
    };
  }

  function principal() {
    return { projectId: fixed.projectId, id: fixed.orchestratorId, role: 'orchestrator', kind: 'agent',
      taskIds: [fixed.taskId] };
  }

  return {
    projectId: fixed.projectId,
    action: GIT_PROFILE,
    readStandingTicket,
    async authenticate({ socket } = {}) {
      if (!(socket instanceof TLSSocket) || !socket.encrypted || !socket.authorized ||
          !loopback.has(socket.localAddress) || !loopback.has(socket.remoteAddress)) return null;
      const cert = socket.getPeerX509Certificate();
      if (!cert) return null;
      const p = identity(cert);
      if (p.fingerprint !== fixed.orchestratorFingerprint || !within(p.validFrom, p.validTo, clock())) return null;
      return (await readStandingTicket(selector))?.principal ?? null;
    },
    async readVerifiedRunner(runnerId) {
      if (runnerId !== fixed.runnerId || !within(expectedRunner.validFrom, expectedRunner.validTo, clock())) return null;
      const grant = await readGitEnrollment(runnerId, fixed.repoId);
      const now = clock();
      if (grant?.runner !== runnerId || grant.repoId !== fixed.repoId || grant.fingerprint !== expectedRunner.fingerprint ||
          !within(expectedRunner.validFrom, Math.min(expectedRunner.validTo, grant.certUntilMs), now)) return null;
      return { ...expectedRunner, validTo: Math.min(expectedRunner.validTo, grant.certUntilMs) };
    },
  };
}
