export const PROFILE = 'pilot-codex-sum-v1';
export const SCOPE = Object.freeze({ workspaceId: 'local-pilot', projectId: 'synthetic-qa', repoId: 'synthetic-input' });
export const PREFIX = '/runner/v1/';
export const MAX_BODY = 2048;
export const RECONCILIATION_DISPOSITIONS = Object.freeze(['not-started-confirmed', 'stopped-confirmed']);
const BRIEF_PREFIX = '隔離試験用の整数を合計してください: ';
const INTEGER = '-?(?:0|[1-9][0-9]{0,3})';
const ADDENDS = new RegExp(`^${INTEGER}(?:, ${INTEGER}){1,7}$`, 'u');

export function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function validId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value);
}

export function validProviderTargetId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u.test(value);
}

export function validCertificateFingerprint(value) {
  return typeof value === 'string' && /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u.test(value);
}

export function encodeWindowsProviderTarget(fingerprint, endpointId, profileId) {
  if (!validCertificateFingerprint(fingerprint) || !validProviderTargetId(endpointId) ||
      !validProviderTargetId(profileId)) return null;
  // Pin the binding to the enrolled certificate even if the row is later rotated.
  return JSON.stringify({ schemaVersion: 1, fingerprint, endpointId, profileId });
}

export function sumBrief(addends) {
  if (typeof addends !== 'string' || addends.length > 56 || !ADDENDS.test(addends)) {
    fail(400, 'Expected 2–8 synthetic integers separated by comma and space');
  }
  return BRIEF_PREFIX + addends;
}

export function expectedAnswer(brief) {
  if (typeof brief !== 'string' || !brief.startsWith(BRIEF_PREFIX)) fail(400, 'Invalid pilot brief');
  const addends = brief.slice(BRIEF_PREFIX.length);
  if (sumBrief(addends) !== brief) fail(400, 'Invalid pilot brief');
  return addends.split(', ').reduce((total, n) => total + Number(n), 0);
}

export function fields(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== names.length || !names.every((name) => Object.hasOwn(value, name))) {
    fail(400, 'Unexpected request fields');
  }
}

export function encodeResult(result, brief) {
  if (result?.status === 'completed') {
    fields(result, ['status', 'answer']);
    if (result.answer !== expectedAnswer(brief)) fail(409, 'Result does not match pilot brief');
    return JSON.stringify({ status: result.status, answer: result.answer });
  }
  fields(result, ['status']);
  if (!['launch-failed', 'worker-failed', 'timed-out', 'invalid-output'].includes(result.status)) {
    fail(400, 'Invalid result status');
  }
  return JSON.stringify(result);
}
