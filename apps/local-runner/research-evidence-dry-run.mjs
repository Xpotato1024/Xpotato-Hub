import { matchResearchEvidenceScope, summarizeResearchEvidenceDryRun } from '../../packages/hub-contracts/research-evidence-summary.mjs';

const unavailable = Object.freeze({state:'not-authorized'});

// Unmounted port for an already trusted host, not a grant issuer or queue
// consumer. The host decides the current scope independently of the request.
// Its epoch must identify one grant/lease revision and never be reused after
// revocation, reassignment or restart. The reader resolves only the bound slot;
// it must not accept paths, commands or fall back to another input source.
// A returned summary is not an accepted execution receipt.
export function createSealedResearchEvidenceDryRun({ readCurrentScope, readBoundSnapshot, clock = Date.now }) {
  return async (request, signal) => {
    try {
      if (signal?.aborted) return unavailable;
      const prior = await readCurrentScope();
      const epoch = prior?.epoch;
      if (signal?.aborted || typeof epoch !== 'string' || !epoch) return unavailable;
      const selector = matchResearchEvidenceScope(request,prior.scope,clock());
      if (!selector) return unavailable;
      const expiry = prior.scope.leaseExpiresAtMs;
      const supplied = await readBoundSnapshot(selector,epoch,signal);
      if (signal?.aborted) return unavailable;
      const current = await readCurrentScope();
      if (signal?.aborted || current?.epoch !== epoch || current.scope?.leaseExpiresAtMs !== expiry) return unavailable;
      return summarizeResearchEvidenceDryRun(selector,current.scope,supplied,clock());
    } catch { return unavailable; }
  };
}
