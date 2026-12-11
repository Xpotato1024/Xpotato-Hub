import { CORRECTION_PROFILE, MAX_SOURCE_CORRECTION_DIFF_BYTES, SOURCE_CORRECTION_DIFF_KIND } from '../local-runner/source-correction.mjs';
import { correctionBinding, sameCorrectionBinding } from './correction-revision.mjs';

const hex = (value, length) => typeof value === 'string' && value.length === length && !/[^a-f0-9]/u.test(value);

// The caller supplies the scope and attempt from an authorized ledger read.
export function projectSourceCorrectionResult(scope, attempt) {
  const receipt = attempt?.receipt;
  const artifact = receipt?.diffArtifact;
  if (attempt?.status !== 'completed' || attempt.profile !== CORRECTION_PROFILE || receipt?.profile !== CORRECTION_PROFILE ||
      artifact?.kind !== SOURCE_CORRECTION_DIFF_KIND || !hex(artifact.sha256, 64) || artifact.sha256 !== receipt.diffSha256 ||
      !Number.isSafeInteger(artifact.byteLength) || artifact.byteLength < 1 || artifact.byteLength > MAX_SOURCE_CORRECTION_DIFF_BYTES ||
      !hex(scope?.scopeId, 64) || !hex(scope.baseSha, 40) || scope.baseSha === scope.headSha ||
      attempt.attemptId !== `correction:${scope.scopeId}` ||
      !sameCorrectionBinding(correctionBinding(scope, attempt), receipt.binding)) return null;

  return { kind: artifact.kind, byteLength: artifact.byteLength, sha256: artifact.sha256 };
}
