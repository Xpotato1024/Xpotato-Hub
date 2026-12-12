import { ChildProcess } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { GIT_PROFILE, gitInput, registeredGitWorkId } from './git-contract.mjs';
import { validId } from './protocol.mjs';
import { createRunnerObservationClient } from './observation-client.mjs';

const observationBudgetMs = 500;
const descriptorFields = ['workId', 'attemptId', 'startedAt', 'projectId', 'taskId', 'runId', 'fence',
  'runnerId', 'fingerprint', 'repoId', 'expectedSha', 'profile', 'expiresAtMs'];
const literal = (value, regex) => typeof value === 'string' && regex.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

// A projection from verified host authority, not an issuer of permission.
// Validate before contacting the wire. The receiver repeats the live grant,
// stored start and certificate checks against authoritative host state.
export function bindFixedGitObservation({ binding, acknowledged, assignment, cert, nowMs }) {
  if (!binding || Object.getPrototypeOf(binding) !== Object.prototype ||
      Reflect.ownKeys(binding).length !== descriptorFields.length || !descriptorFields.every(key => {
        const field = Object.getOwnPropertyDescriptor(binding, key);
        return field?.enumerable && Object.hasOwn(field, 'value');
      })) return null;
  const { workId, attemptId, startedAt, taskId, projectId, runId, fence, runnerId,
    fingerprint, repoId, expectedSha, profile, expiresAtMs } = binding;
  if (!literal(workId, /^handoff-[a-f0-9]{56}$/u) || !validId(attemptId) || !validId(runnerId) ||
      !literal(projectId, /^hub-project-[a-f0-9]{64}$/u) || !literal(taskId, /^[a-z0-9][a-z0-9-]{1,79}$/u) ||
      !literal(runId, /^run_[0-9a-f-]{36}$/u) || !positive(fence) || !positive(nowMs) ||
      !positive(startedAt) || startedAt > nowMs || !positive(expiresAtMs) || nowMs >= expiresAtMs ||
      profile !== GIT_PROFILE || profile !== assignment?.profile || repoId !== assignment.repoId ||
      expectedSha !== assignment.expectedSha || workId !== acknowledged?.workId ||
      attemptId !== acknowledged?.attemptId || startedAt !== acknowledged?.startedAt ||
      workId !== registeredGitWorkId(projectId,taskId,runId,fence)) return null;
  try {
    gitInput(repoId, expectedSha);
    const identity = new X509Certificate(cert);
    if (identity.fingerprint256 !== fingerprint || nowMs < Date.parse(identity.validFrom) ||
        nowMs >= Date.parse(identity.validTo)) return null;
  } catch { return null; }
  return Object.freeze({ taskId, runId, fence, workId, attemptId, startedAt });
}
async function bounded(work) {
  let timer;
  try {
    return await Promise.race([work, new Promise(resolve => { timer = setTimeout(() => resolve(false), observationBudgetMs); })]);
  } finally { clearTimeout(timer); }
}

// Host-only capability. The resolver selects a binding from the already
// verified exact standing project grant. The existing Hub mTLS route again
// checks that grant and the durable started attempt; the resolver cannot make work.
export function fixedGitObserver(resolveTrustedBinding) {
  if (typeof resolveTrustedBinding !== 'function') throw new TypeError('trusted observation binding resolver required');
  return async ({ config, acknowledged, assignment }, signal) => {
    if (signal?.aborted) return null;
    const binding = bindFixedGitObservation({ binding: resolveTrustedBinding(acknowledged),
      acknowledged, assignment, cert: config?.cert, nowMs: Date.now() });
    if (!binding) return null;
    const stream = createRunnerObservationClient(config, binding);
    try {
      if (!await bounded(stream.connect()) || signal?.aborted) { stream.close(); return null; }
    } catch { stream.close(); return null; }
    let published = Promise.resolve(false), observed = false, closed = false;
    function child(process) {
      if (closed || observed || !(process instanceof ChildProcess)) return;
      observed = true;
      const sample = phase => {
        const epoch = stream.readProviderObservationEpoch();
        const observedAt = Date.now();
        if (!epoch || observedAt <= epoch.issuedAtMs || closed || signal?.aborted) return;
        const frame = { phase, processId: process.pid, workId: acknowledged.workId,
          attemptId: acknowledged.attemptId, leaseStartedAt: acknowledged.startedAt, observedAt };
        published = published.then(() => stream.observeProviderProcess(frame, signal, epoch)).catch(() => false);
      };
      process.once('spawn', () => sample('spawned'));
      process.once('exit', () => sample('exited'));
    }
    return { child, async close() {
      try { await bounded(published); } finally { closed = true; stream.close(); }
    } };
  };
}
