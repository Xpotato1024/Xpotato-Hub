import { createHash } from 'node:crypto';
import { fail, fields, validId } from './protocol.mjs';

export const GIT_PROFILE = 'local-git-preflight-v1';
export const gitScope = (repoId) => ({ workspaceId: 'local-pilot', projectId: 'development-support', repoId });

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const ERRORS = ['local-grant-missing', 'checkout-identity', 'unsupported-checkout',
  'git-launch', 'git-exit', 'timeout', 'output-limit', 'invalid-output', 'checkout-changed', 'aborted'];

export function gitInput(repoId, expectedSha) {
  if (!validId(repoId) || typeof expectedSha !== 'string' || !SHA.test(expectedSha)) {
    fail(400, 'Expected a logical repository ID and a full lowercase Git commit SHA');
  }
  return { repoId, expectedSha };
}

export function encodeGitResult(result, expectedSha) {
  const { status } = result ?? {};
  if (status === 'error') {
    fields(result, ['status', 'code']);
    if (!ERRORS.includes(result.code)) fail(400, 'Unknown Git preflight error');
    return JSON.stringify({ status, code: result.code });
  }
  fields(result, ['status', 'headSha', 'dirty']);
  const { headSha, dirty } = result;
  if (typeof headSha !== 'string' || !SHA.test(headSha) || typeof dirty !== 'boolean') {
    fail(400, 'Invalid Git preflight metadata');
  }
  const observed = headSha !== expectedSha ? 'mismatch' : dirty ? 'dirty' : 'matched';
  if (status !== observed) fail(409, 'Inconsistent Git preflight status');
  return JSON.stringify({ status, headSha, dirty });
}

export const CORRECTION_PROFILE = 'registered-text-correction-v1';
export const CORRECTION_RELEASE_MAX_MS = 5 * 60 * 1000;
const MAX_TEXT_BYTES = 16 * 1024;
const hex = (value, length) => typeof value === 'string' && value.length === length && !/[^0-9a-f]/u.test(value);
const numericId = (value) => typeof value === 'string' && /^[1-9][0-9]{0,19}$/u.test(value);
const sized = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_TEXT_BYTES;

export function correctionRelease(value) {
  const keys = ['runner', 'fingerprint', 'repoId', 'taskId', 'attemptId', 'repositoryId', 'prId', 'number', 'headSha',
    'file', 'expectedBytes', 'expectedSha256', 'releasedAt', 'expiresAt'];
  fields(value, keys);
  if (![value.runner, value.repoId].every(validId) || typeof value.fingerprint !== 'string' ||
    !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u.test(value.fingerprint) ||
    typeof value.taskId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(value.taskId) ||
    typeof value.attemptId !== 'string' || !/^correction:[a-f0-9]{64}$/u.test(value.attemptId) ||
    !numericId(value.repositoryId) || !numericId(value.prId) || !Number.isSafeInteger(value.number) || value.number < 1 ||
    !hex(value.headSha, 40) || typeof value.file !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,59}\.txt$/u.test(value.file) ||
    /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\.txt$/u.test(value.file) ||
    !sized(value.expectedBytes) || !hex(value.expectedSha256, 64) ||
    !Number.isSafeInteger(value.releasedAt) || !Number.isSafeInteger(value.expiresAt) || value.releasedAt < 0 ||
    value.expiresAt <= value.releasedAt || value.expiresAt - value.releasedAt > CORRECTION_RELEASE_MAX_MS) {
    fail(400, 'Invalid text correction release');
  }
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

export function correctionIsFresh(release, now) {
  return release.releasedAt <= now && now < release.expiresAt;
}

export function encodeCorrectionResult(result, release) {
  if (result?.status === 'verification-failed') {
    fields(result, ['status']);
    return JSON.stringify(result);
  }
  const keys = ['status', 'headSha', 'changedPaths', 'fileBytes', 'fileSha256', 'diffSha256'];
  fields(result, keys);
  if (result.status !== 'verified' || result.headSha !== release.headSha ||
    !Array.isArray(result.changedPaths) || result.changedPaths.length !== 1 || result.changedPaths[0] !== release.file ||
    result.fileBytes !== release.expectedBytes || result.fileSha256 !== release.expectedSha256 || !hex(result.diffSha256, 64)) {
    fail(409, 'Correction result does not match release');
  }
  return JSON.stringify(Object.fromEntries(keys.map((key) => [key, result[key]])));
}

// Source lease identity, independent of retry command or mutable routing grant.
export function registeredGitWorkId(projectId, taskId, runId, fence) {
  return 'handoff-' + createHash('sha256')
    .update(JSON.stringify(['registered-runner-handoff-v1', projectId, taskId, runId, fence]))
    .digest('hex').slice(0, 56);
}
