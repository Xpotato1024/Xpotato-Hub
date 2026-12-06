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
