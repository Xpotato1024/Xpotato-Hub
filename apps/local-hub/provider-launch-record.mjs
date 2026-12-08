import { win32 } from 'node:path';
import { validCertificateFingerprint, validId, validProviderTargetId } from '../local-runner/protocol.mjs';
import { maxOwnerBindingBytes } from '../local-runner/provider-owner-binding.mjs';
import { verifyProviderLaunchPolicy } from '../local-runner/provider-grant-directory-policy.mjs';
import { readProtectedProviderLaunchSnapshot } from '../local-runner/provider-grant-directory-reader.mjs';
import { readProviderProvisioningSelector } from '../local-runner/provider-owner-binding-windows.mjs';

const fields = ['schemaVersion', 'runnerId', 'endpointId', 'profileId', 'ownerSid',
  'certificateFingerprint', 'queuePath', 'queueId', 'grantOwnerId'];

export function readProviderEnrollmentSettings(env) {
  const { HUB_REVIEW_REGISTERED_QUEUE_DB: queuePath, HUB_REVIEW_REGISTERED_RUNNER: runner,
    HUB_REVIEW_REGISTERED_FINGERPRINT: fingerprint } = env;
  if (!validId(runner) || !validCertificateFingerprint(fingerprint) || !validQueuePath(queuePath)) {
    throw new Error('Expected the existing registered Runner, certificate fingerprint and canonical queue path');
  }
  return { runner, fingerprint, queuePath };
}

function validQueuePath(path) {
  return typeof path === 'string' && /^[A-Z]:\\[^\\]/iu.test(path) && win32.normalize(path) === path &&
    !/[\x00-\x1f\x7f/:"<>|?*]|[ .](?:\\|$)/u.test(path.slice(2));
}

// Produce publication bytes only. The provisioner owns the protected file
// installation and the existing operation grants. This never enrolls a Runner.
export async function writeProviderLaunchRecord(grantOwnerId, env, {
  readSelector = readProviderProvisioningSelector, openQueue, windowsOptions,
} = {}) {
  const { runner, fingerprint, queuePath } = readProviderEnrollmentSettings(env);
  const installed = await readSelector(windowsOptions);
  if (installed?.binding.runnerId !== runner || !validProviderTargetId(grantOwnerId)) {
    throw new Error('Expected the OS-protected selector and existing grant owner');
  }
  const { binding, expectedOwnerSid } = installed;
  const open = openQueue ?? (await import('../local-runner/storage.mjs')).openExistingCorrectionQueue;
  const queue = open(queuePath, { readOnly: true });
  try {
    if (queue.readWindowsProviderEnrollmentForDisplay(runner, fingerprint, binding) !== 'active') {
      throw new Error('Expected an active Windows provider enrollment');
    }
    const bytes = Buffer.from(JSON.stringify({
      ...binding, ownerSid: expectedOwnerSid, certificateFingerprint: fingerprint, queuePath,
      queueId: queue.correctionQueueId(), grantOwnerId,
    }) + '\n', 'utf8');
    if (!parseProviderLaunchRecord(bytes, { expectedOwnerSid, binding, fingerprint, queuePath })) {
      throw new Error('Invalid provider launch record');
    }
    return bytes;
  } finally {
    queue.close();
  }
}

// Data only. The caller must independently establish the expected values and
// verify the file's protection and the live queue, owner, and operation grant.
export function parseProviderLaunchRecord(bytes, expected) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maxOwnerBindingBytes) return null;
  try {
    const { expectedOwnerSid, binding, fingerprint, queuePath } = expected ?? {};
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const record = JSON.parse(source);
    if (record === null || typeof record !== 'object' || Array.isArray(record) ||
        Object.keys(record).length !== fields.length || !fields.every(field => Object.hasOwn(record, field)) ||
        record.schemaVersion !== 1 || !validId(record.runnerId) ||
        ![record.endpointId, record.profileId, record.grantOwnerId].every(validProviderTargetId) ||
        record.runnerId !== binding.runnerId || record.endpointId !== binding.endpointId ||
        record.profileId !== binding.profileId || typeof expectedOwnerSid !== 'string' || record.ownerSid !== expectedOwnerSid ||
        record.certificateFingerprint !== fingerprint || !validCertificateFingerprint(fingerprint) ||
        !validQueuePath(queuePath) || record.queuePath !== queuePath ||
        typeof record.queueId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(record.queueId)) return null;

    // All accepted fields are scalars. Reject duplicate keys, even when escaped.
    const separators = source.replace(/"(?:[^"\\]|\\[\s\S])*"/gu, '').split(':').length - 1;
    return separators === fields.length ? Object.freeze(record) : null;
  } catch {
    return null;
  }
}

async function readLaunchBytes({ applicationRoot, expectedOwnerSid }, windowsOptions) {
  const protectedDirectory = win32.join(applicationRoot, 'provider-authority');
  const result = await readProtectedProviderLaunchSnapshot(protectedDirectory, expectedOwnerSid, windowsOptions);
  if (!result || !verifyProviderLaunchPolicy({
    protectedDirectory, expectedOwnerSid, trustedSids: ['S-1-5-18', 'S-1-5-32-544'],
  }, result.snapshot)) return null;

  return result.bytes;
}

export async function readProviderLaunchRecord(expected, windowsOptions) {
  return parseProviderLaunchRecord(await readLaunchBytes(expected, windowsOptions), expected);
}

// Runner obtains the queue path from this protected record. The caller must
// prove the live queue identity, enrollment, and certificate independently.
export async function readRunnerProviderLaunchRecord(selector, fingerprint, windowsOptions) {
  const bytes = await readLaunchBytes(selector, windowsOptions);
  if (!bytes) return null;
  try {
    const { queuePath } = JSON.parse(bytes.toString('utf8'));
    return parseProviderLaunchRecord(bytes, { ...selector, queuePath, fingerprint });
  } catch {
    return null;
  }
}
