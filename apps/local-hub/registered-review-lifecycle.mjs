import { isDeepStrictEqual } from 'node:util';
import { correctionRelease } from '../local-runner/git-contract.mjs';
import { fail } from '../local-runner/protocol.mjs';
import { isExpiredUnissuedSealingReady, readyRegisteredReviewQueue } from '../local-runner/storage.mjs';
import { consumeIntakeDispatch } from './review-intake.mjs';

const heldAdapters = new WeakSet();
const heldQueues = new WeakMap();

export const isHeldRegisteredReviewAdapterReady = adapter =>
  heldAdapters.has(adapter) && isExpiredUnissuedSealingReady(heldQueues.get(adapter));

// Supply the result through createLocalReviewIntake's trusted in-process callback.
// The caller owns the verified grant and the open queue's lifetime.
export function createRegisteredReviewAdapter({ workId, scope, validFrom, validTo }, queue) {
  if (typeof workId !== 'string' || !/^[a-f0-9]{64}$/u.test(workId) ||
      !Number.isSafeInteger(validFrom) || !Number.isSafeInteger(validTo) ||
      validFrom < 0 || validTo <= validFrom) {
    fail(400, 'Invalid registered review scope');
  }
  // Validate the static fields with a minimal release window inside the grant.
  const held = correctionRelease({
    ...scope, releasedAt: validFrom, expiresAt: validFrom + 1,
  });
  delete held.releasedAt;
  delete held.expiresAt;
  if (!isDeepStrictEqual(scope, held)) fail(400, 'Invalid registered review scope');
  const registeredQueue = readyRegisteredReviewQueue(queue);
  if (!registeredQueue) fail(503, 'Registered review queue is unavailable');
  Object.freeze(held);
  const { releaseCorrection: enqueue, readCorrectionOutcome: readOutcome } = registeredQueue;
  const matchesGrant = (requestedWorkId, identity) =>
    requestedWorkId === workId && isDeepStrictEqual(identity, held);
  const check = (requestedWorkId, requestedRelease) => {
    if (!consumeIntakeDispatch(requestedWorkId, requestedRelease)) {
      fail(403, 'Registered review grant mismatch');
    }
    const { releasedAt, expiresAt, ...requestedIdentity } = requestedRelease;
    if (releasedAt < validFrom || expiresAt > validTo ||
        !matchesGrant(requestedWorkId, requestedIdentity)) {
      fail(403, 'Registered review grant mismatch');
    }
  };
  const { runner, fingerprint, repoId, expectedBytes, expectedSha256 } = held;
  const adapter = Object.freeze({
    runner, fingerprint, repoId, expectedBytes, expectedSha256,
    preflightCorrection(requestedWorkId, candidate) {
      const { releasedAt, expiresAt, ...identity } = correctionRelease(candidate);
      if (!matchesGrant(requestedWorkId, identity) || releasedAt < validFrom || releasedAt >= validTo) {
        fail(403, 'Registered review grant mismatch');
      }
      return Math.min(expiresAt, validTo);
    },
    releaseCorrection(requestedWorkId, requestedRelease) {
      check(requestedWorkId, requestedRelease);
      return enqueue(workId, requestedRelease);
    },
    readCorrectionOutcome(requestedWorkId, requestedRelease) {
      check(requestedWorkId, requestedRelease);
      return readOutcome(workId, requestedRelease);
    },
  });
  heldQueues.set(adapter, queue);
  heldAdapters.add(adapter);
  return adapter;
}
