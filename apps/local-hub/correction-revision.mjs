import { sameCorrectionBinding } from '../local-runner/correction-binding.mjs';
export { correctionBinding, sameCorrectionBinding } from '../local-runner/correction-binding.mjs';

export function decideCorrectionRevision({ assigned, current, unresolved, measurement, reserved = false }) {
  if (!sameCorrectionBinding(assigned, current)) return 'stale';
  if (reserved) return 'duplicate';
  if (!Array.isArray(unresolved) || unresolved.length !== 0 || !measurement) return 'waiting';
  if (!sameCorrectionBinding(assigned, measurement.binding) ||
      measurement.status !== 'matched' || measurement.headSha !== assigned.headSha || measurement.dirty !== false) {
    return 'stale';
  }
  return 'ready';
}
