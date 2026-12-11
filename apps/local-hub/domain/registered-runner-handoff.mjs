import { authorize, digest, executionState, fail } from './workflow.mjs';
import { GIT_PROFILE, gitInput } from '../../local-runner/git-contract.mjs';
import { validId } from '../../local-runner/protocol.mjs';

const bindingFields = ['ticketId', 'projectId', 'taskId', 'runId', 'fence', 'actorId',
  'intentRef', 'approvalRef', 'environment', 'scope', 'planVersion', 'runnerId', 'fingerprint',
  'repoId', 'expectedSha', 'profile'];
const receiptStates = ['pending', 'accepted', 'expired-unstarted', 'reconciled'];
const fields = (value, names) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Reflect.ownKeys(value).length === names.length &&
  names.every(name => Object.getOwnPropertyDescriptor(value, name)?.enumerable &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(value, name), 'value'));
const token = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const validTime = value => Number.isSafeInteger(value) && value >= 0;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const sha256 = /^[a-f0-9]{64}$/u;
const need = (ok, error, status = 409) => { if (!ok) fail(error, status); };

function binding(value) {
  need(fields(value, bindingFields), 'runner-binding-fields', 400);
  const { repoId, expectedSha, profile, fingerprint, taskId, fence, runnerId, planVersion, environment } = value;
  need(['ticketId', 'projectId', 'runId', 'actorId', 'intentRef', 'approvalRef', 'scope'].every(
    key => token(value[key])) && matches(taskId, /^[a-z0-9][a-z0-9-]{1,79}$/u) &&
    validId(runnerId) && positive(fence) && positive(planVersion) && profile === GIT_PROFILE &&
    ['LLM-01', 'local-future'].includes(environment) && matches(fingerprint, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u),
  'runner-binding-values', 400);
  gitInput(repoId, expectedSha);
  return { ...value };
}

function orderedId(b) {
  // The source lease, not a retry command, determines the SQLite work identity.
  // Deliberately exclude mutable routing/grant fields from the uniqueness key.
  return 'handoff-' + digest(['registered-runner-handoff-v1', b.projectId, b.taskId, b.runId, b.fence]).slice(0, 56);
}

function packet(input) {
  need(fields(input, ['version', 'workId', 'binding', 'expiresAtMs', 'ticketDigest'])
    && input.version === 1 && validTime(input.expiresAtMs) && matches(input.ticketDigest, sha256),
  'runner-packet-invalid', 400);
  const b = binding(input.binding);
  need(input.workId === orderedId(b), 'runner-work-id-mismatch', 400);
  return { ...input, binding: b };
}

function same(left, right) { return digest(left) === digest(right); }

// Pure guard for use under the existing source lease lock. 'live' and 'ticket'
// come from trusted host-side lookups of the canonical ledger and authenticated
// standing project approval respectively, never from MCP or Runner arguments.
// No output by itself grants permission, writes a queue row, or starts a worker.
export function prepareRegisteredRunnerHandoff({ candidate, live, ticket, prior = null, nowMs }) {
  const b = binding(candidate);
  need(validTime(nowMs) && live?.principal?.role === 'orchestrator' &&
    live.principal.kind === 'agent' && live.principal.id === b.actorId, 'runner-orchestrator-unconfirmed', 403);
  authorize(live.principal, b.taskId);
  const { item, task, projectId, planVersion, intentRef } = live;
  const run = Array.isArray(item?.runs) ? item.runs.at(-1) : null;
  need(task?.id === b.taskId && task.status !== '完了' && projectId === b.projectId &&
    item?.taskId === b.taskId && planVersion === b.planVersion && intentRef === b.intentRef &&
    item.executionApproved === true && item.authorizedKinds?.includes('agent') &&
    item.environment === b.environment && item.scope === b.scope && item.approvalRef === b.approvalRef &&
    run?.id === b.runId && run.fence === b.fence && run.actor?.id === b.actorId &&
    run.actor?.kind === live.principal.kind && run.environment === b.environment &&
    run.scope === b.scope && run.approvalRef === b.approvalRef && !run.result && !run.reconciledAt &&
    ['claimed', 'running'].includes(executionState(item, nowMs)),
  'runner-source-lease-mismatch');
  const leaseMs = Date.parse(run.leaseUntil);
  need(fields(ticket, ['binding', 'expiresAtMs']) && same(binding(ticket.binding), b) &&
    validTime(ticket.expiresAtMs) && validTime(leaseMs) && nowMs < Math.min(ticket.expiresAtMs, leaseMs),
  'runner-ticket-unapproved-or-expired', 403);

  const next = packet({ version: 1, workId: orderedId(b), binding: b,
    expiresAtMs: Math.min(ticket.expiresAtMs, leaseMs), ticketDigest: digest(ticket) });
  if (prior === null) return { kind: 'prepare', packet: next };
  need(fields(prior, ['packet', 'state']) && receiptStates.includes(prior.state), 'runner-prior-invalid');
  const old = packet(prior.packet), previous = old.binding;
  need(previous.projectId === b.projectId && previous.taskId === b.taskId, 'runner-prior-scope-mismatch');
  if (old.workId === next.workId) {
    need(same(previous, b) && old.ticketDigest === next.ticketDigest, 'runner-run-already-bound');
    need(['pending', 'accepted'].includes(prior.state) && nowMs < old.expiresAtMs &&
      old.expiresAtMs <= next.expiresAtMs, 'runner-handoff-no-longer-live');
    // Return the original deadline: renewal of the source lease never extends an
    // already prepared handoff and cannot create a second work identity.
    return { kind: 'replay', packet: old, state: prior.state };
  }
  need(b.fence > previous.fence && b.runId !== previous.runId &&
    ['expired-unstarted', 'reconciled'].includes(prior.state), 'runner-previous-work-unresolved');
  return { kind: 'replace', packet: next, replaces: old.workId };
}

// Run this under the same source lock at the Runner start-permit boundary, with
// 'prior' from durable host state. A queue receipt is not a start authorization.
export function verifyRegisteredRunnerHandoff(requested, context) {
  const offered = packet(requested);
  // The authenticated Runner transport supplies 'peer'; a self-reported name or
  // fingerprint inside a work request cannot satisfy this check.
  const { peer, nowMs } = context;
  need(peer?.runnerId === offered.binding.runnerId && peer.fingerprint === offered.binding.fingerprint &&
    validTime(peer.validFromMs) && validTime(peer.validToMs) && validTime(nowMs) &&
    peer.validFromMs <= nowMs && nowMs < peer.validToMs, 'runner-peer-mismatch', 403);
  const verified = prepareRegisteredRunnerHandoff({ ...context, candidate: offered.binding });
  need(verified.kind === 'replay' && verified.state === 'accepted' && same(offered, verified.packet),
    'runner-start-binding-mismatch', 403);
  return verified.packet;
}
