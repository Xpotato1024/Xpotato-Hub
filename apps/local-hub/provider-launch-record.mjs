import { win32 } from 'node:path';
import { validCertificateFingerprint, validId, validProviderTargetId } from '../local-runner/protocol.mjs';
import { maxOwnerBindingBytes } from '../local-runner/provider-owner-binding.mjs';
import { verifyProviderLaunchPolicy } from '../local-runner/provider-grant-directory-policy.mjs';
import { readProtectedProviderLaunchSnapshot } from '../local-runner/provider-grant-directory-reader.mjs';

const fields = ['schemaVersion', 'runnerId', 'endpointId', 'profileId', 'ownerSid',
  'certificateFingerprint', 'queuePath', 'queueId', 'grantOwnerId'];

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
        typeof queuePath !== 'string' || !/^[A-Z]:\\[^\\]/iu.test(queuePath) || win32.normalize(queuePath) !== queuePath ||
        /[\x00-\x1f\x7f/:"<>|?*]|[ .](?:\\|$)/u.test(queuePath.slice(2)) || record.queuePath !== queuePath ||
        typeof record.queueId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(record.queueId)) return null;

    // All accepted fields are scalars. Reject duplicate keys, even when escaped.
    const separators = source.replace(/"(?:[^"\\]|\\[\s\S])*"/gu, '').split(':').length - 1;
    return separators === fields.length ? Object.freeze(record) : null;
  } catch {
    return null;
  }
}

export async function readProviderLaunchRecord({ applicationRoot, expectedOwnerSid, binding, fingerprint, queuePath },
  windowsOptions) {
  const protectedDirectory = win32.join(applicationRoot, 'provider-authority');
  const result = await readProtectedProviderLaunchSnapshot(protectedDirectory, expectedOwnerSid, windowsOptions);
  if (!result || !verifyProviderLaunchPolicy({
    protectedDirectory, expectedOwnerSid, trustedSids: ['S-1-5-18', 'S-1-5-32-544'],
  }, result.snapshot)) return null;

  return parseProviderLaunchRecord(result.bytes, { expectedOwnerSid, binding, fingerprint, queuePath });
}
