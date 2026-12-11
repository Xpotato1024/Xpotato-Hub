import { createWorkerObservationReceiver } from '../../../packages/hub-contracts/worker-observation-receiver.mjs';

const maxAttempts = 128;
const isActiveStatus = status => status === 'spawned' || status === 'heartbeat';

// Observation only. Current canonical run+queue start+standing approval are
// proven by the existing dispatch guard before any frame reaches the observer.
export function createRegisteredRunnerObservation(controller, { staleAfterMs, challengeTtlMs }, clock) {
  if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0 || !Number.isFinite(challengeTtlMs) ||
      challengeTtlMs <= 0 || challengeTtlMs > staleAfterMs) throw new TypeError('Invalid observation policy');
  const attempts = new Map();
  let inCanonicalGuard = false;
  function withReceiver(identity, binding, accept, isCurrentConnection) {
    return controller.withRunningObservation(identity, binding, ({ workId, expiresAtMs, runnerId }) => {
      const now = clock();
      for (const [key, entry] of attempts) if (entry.expiresAtMs <= now) attempts.delete(key);
      let entry = attempts.get(workId);
      if (!entry) {
        if (attempts.size >= maxAttempts) throw Object.assign(new Error('Observation receiver busy'), { status: 429 });
        const receiver = createWorkerObservationReceiver({ ...binding, reportedHost: runnerId,
          // Adapter/profile label, not a provider-confirmed model assertion.
          reportedModel: 'fixed-git-preflight' }, { staleAfterMs, challengeTtlMs,
          authorizeConnection: () => inCanonicalGuard });
        entry = { expiresAtMs, receiver, binding: Object.freeze({ ...binding }), peer: Object.freeze({ ...identity }), runnerId, evidence: null };
        attempts.set(workId, entry);
      }
      inCanonicalGuard = true;
      try {
        const before = entry.receiver.read().receipt;
        const response = accept(entry.receiver);
        const after = entry.receiver.read().receipt;
        if (after !== before) entry.evidence = { receipt: after, serverObservedAtMs: clock(), isCurrentConnection };
        return response;
      }
      finally { inCanonicalGuard = false; }
    });
  }
  async function readObservedEntry(entry) {
    if (!entry?.evidence) return null;
    try {
      return await controller.withRunningObservation(entry.peer, entry.binding, () => {
        const { status, receipt } = entry.receiver.read();
        if (!isActiveStatus(receipt?.kind) || !(isActiveStatus(status) || status === 'stale')) return null;
        return entry.evidence.receipt === receipt ? { status, ...entry.evidence } : null;
      });
    } catch { return null; }
  }
  async function readWorkerObservation(taskId, runId, fence) {
    const entry = [...attempts.values()].find(({binding}) =>
      binding.taskId === taskId && binding.runId === runId && binding.fence === fence);
    const observed = await readObservedEntry(entry);
    return observed && Object.freeze({ registeredMachine: entry.runnerId,
      status: isActiveStatus(observed.status) && observed.isCurrentConnection?.() === true ? 'fresh' : 'stale', requestedModel: null,
      providerConfirmedModel: null, serverObservedAtMs: observed.serverObservedAtMs });
  }
  async function readEndpointObservationCounts(endpoints) {
    const eligible = new Set(endpoints);
    const verified = [];
    // Sequential reads avoid flooding the existing serialized canonical guard.
    for (const entry of [...attempts.values()]) {
      if (!eligible.has(entry.runnerId) || entry.expiresAtMs <= clock() ||
          entry.receiver.read().status === 'finished') continue;
      const observed = await readObservedEntry(entry);
      if (observed) verified.push(entry);
    }
    const counts = new Map();
    for (const entry of verified) {
      const { runnerId, expiresAtMs, receiver, evidence } = entry;
      const { status, receipt } = receiver.read();
      if (expiresAtMs <= clock() || !isActiveStatus(receipt?.kind) || evidence?.receipt !== receipt) continue;
      // Each newer receipt passed the same canonical guard at ingestion. Read its matching
      // evidence after the asynchronous guards, so a heartbeat cannot reset the count.
      const active = isActiveStatus(status) && evidence.isCurrentConnection?.() === true;
      const previous = counts.get(runnerId);
      counts.set(runnerId, {
        activeObservedGitJobs: (previous?.activeObservedGitJobs ?? 0) + Number(active),
        lastGitObservationAtMs: Math.max(previous?.lastGitObservationAtMs ?? 0, evidence.serverObservedAtMs),
      });
    }
    return counts;
  }
  return Object.freeze({ withReceiver, readWorkerObservation, readEndpointObservationCounts });
}
