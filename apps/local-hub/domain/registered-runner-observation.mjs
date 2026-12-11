import { createWorkerObservationReceiver } from '../../../packages/hub-contracts/worker-observation-receiver.mjs';

const maxAttempts = 128;

// Observation only. Current canonical run+queue start+standing approval are
// proven by the existing dispatch guard before any frame reaches the observer.
export function createRegisteredRunnerObservation(controller, { staleAfterMs, challengeTtlMs }, clock) {
  if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0 || !Number.isFinite(challengeTtlMs) ||
      challengeTtlMs <= 0 || challengeTtlMs > staleAfterMs) throw new TypeError('Invalid observation policy');
  const attempts = new Map();
  let inCanonicalGuard = false;
  function withReceiver(identity, binding, accept) {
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
        entry = { expiresAtMs, receiver, binding: Object.freeze({ ...binding }), peer: Object.freeze({ ...identity }), runnerId, observedUtc: null };
        attempts.set(workId, entry);
      }
      inCanonicalGuard = true;
      try {
        const before = entry.receiver.read().receipt;
        const response = accept(entry.receiver);
        const after = entry.receiver.read().receipt;
        if (after !== before) entry.observedUtc = clock();
        return response;
      }
      finally { inCanonicalGuard = false; }
    });
  }
  async function readObservedEntry(entry) {
    if (!entry || entry.observedUtc === null) return null;
    try {
      return await controller.withRunningObservation(entry.peer, entry.binding, () => {
        const { status, receipt } = entry.receiver.read();
        if (!['spawned', 'heartbeat'].includes(receipt?.kind) ||
            !['spawned', 'heartbeat', 'stale'].includes(status)) return null;
        return Object.freeze({ registeredMachine: entry.runnerId, status: status === 'stale' ? 'stale' : 'fresh',
          requestedModel: null, providerConfirmedModel: null, serverObservedAtMs: entry.observedUtc });
      });
    } catch { return null; }
  }
  function readWorkerObservation(taskId, runId, fence) {
    return readObservedEntry([...attempts.values()].find(({binding}) =>
      binding.taskId === taskId && binding.runId === runId && binding.fence === fence));
  }
  async function readEndpointObservationCounts(endpoints) {
    const eligible = new Set(endpoints);
    const counts = new Map();
    // Sequential reads avoid flooding the existing serialized canonical guard.
    for (const entry of [...attempts.values()]) {
      if (!eligible.has(entry.runnerId) || entry.expiresAtMs <= clock() ||
          entry.receiver.read().status === 'finished') continue;
      const observation = await readObservedEntry(entry);
      if (!observation) continue;
      counts.set(entry.runnerId,(counts.get(entry.runnerId) ?? 0) + Number(observation.status === 'fresh'));
    }
    return counts;
  }
  return Object.freeze({ withReceiver, readWorkerObservation, readEndpointObservationCounts });
}
