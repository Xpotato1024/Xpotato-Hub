import { sameCorrectionBinding } from './correction-binding.mjs';
import { correctionIsFresh, correctionRelease } from './git-contract.mjs';

const id = value => typeof value === 'string' && /^[1-9][0-9]{0,19}$/u.test(value);
const matchesId = (approved, observed) => id(approved) &&
  (typeof observed === 'string' || Number.isSafeInteger(observed)) && approved === String(observed);

// Use the current observation and clock at eligibility and again where the slot is established.
export function registeredCorrectionIsEligible(approval, candidate, observation, now) {
  let release;
  try {
    release = correctionRelease(candidate);
  } catch (error) {
    if (error.status !== 400) throw error;
    return false;
  }
  if (!sameCorrectionBinding(approval, release) || !Number.isSafeInteger(now) ||
      !correctionIsFresh(release, now)) return false;

  return (observation?.status === 'observed' || observation?.status === 'no-checks') &&
    observation.pullState === 'open' && typeof approval.repository === 'string' && approval.repository.length > 0 &&
    observation.repository === approval.repository && observation.number === approval.number &&
    matchesId(approval.repositoryId, observation.repositoryId) &&
    matchesId(approval.installationId, observation.installationId) && matchesId(approval.ownerId, observation.ownerId) &&
    matchesId(approval.prId, observation.pullId) &&
    typeof approval.baseSha === 'string' && /^[a-f0-9]{40}$/u.test(approval.baseSha) &&
    approval.baseSha !== approval.headSha && observation.baseSha === approval.baseSha &&
    observation.headSha === approval.headSha &&
    Number.isSafeInteger(observation.observedAt) && Number.isSafeInteger(observation.expiresAt) &&
    observation.observedAt >= 0 && observation.observedAt <= now && now < observation.expiresAt;
}
