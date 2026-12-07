const bindingKeys = ['taskId', 'attemptId', 'repositoryId', 'prId', 'number', 'headSha'];
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 128 &&
  value.isWellFormed() && !/[\x00-\x20\x7f]/u.test(value);

export function correctionBinding(scope, attempt) {
  if (!label(scope?.taskId) || attempt?.taskId !== scope.taskId || !label(attempt.attemptId) ||
      !id(scope.repositoryId) || !id(scope.prId) || !Number.isSafeInteger(scope.number) ||
      scope.number < 1 || !sha(scope.headSha)) return null;
  const { taskId, repositoryId, prId, number, headSha } = scope;
  return { taskId, attemptId: attempt.attemptId, repositoryId, prId, number, headSha };
}

export function decideCorrectionRevision({ assigned, current, unresolved, measurement, reserved = false }) {
  if (!assigned || !current || bindingKeys.some(key => assigned[key] !== current[key])) return 'stale';
  if (reserved) return 'duplicate';
  if (!Array.isArray(unresolved) || unresolved.length !== 0 || !measurement) return 'waiting';
  if (!measurement.binding || bindingKeys.some(key => measurement.binding[key] !== assigned[key]) ||
      measurement.status !== 'matched' || measurement.headSha !== assigned.headSha || measurement.dirty !== false) {
    return 'stale';
  }
  return 'ready';
}
