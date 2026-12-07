import { verifyProviderOwnerBindingPolicy } from './provider-grant-directory-policy.mjs';
import { readProviderOwnerBindingSnapshot } from './provider-grant-directory-reader.mjs';
import { parseProviderOwnerBinding } from './provider-owner-binding.mjs';

const windowsTrustees = Object.freeze(['S-1-5-18', 'S-1-5-32-544']);

// The launcher supplies the independently pinned application root and owner
// SID, and selects eligible tuples from its trusted enrollment/profile data.
// A returned selector grants no authority. The caller must still check live
// registration, execution context and operation-specific grants before use.
export async function readWindowsProviderOwnerBinding({ applicationRoot, expectedOwnerSid, enrolledTargets } = {},
  windowsOptions) {
  if (!Array.isArray(enrolledTargets) || enrolledTargets.length === 0) return null;
  const result = await readProviderOwnerBindingSnapshot(applicationRoot, expectedOwnerSid, windowsOptions);
  if (!result || !verifyProviderOwnerBindingPolicy({
    protectedDirectory: applicationRoot, expectedOwnerSid, trustedSids: windowsTrustees,
  }, result.snapshot)) return null;

  const binding = parseProviderOwnerBinding(result.bytes);
  return binding && enrolledTargets.some(target => target?.runnerId === binding.runnerId &&
    target.endpointId === binding.endpointId && target.profileId === binding.profileId) ? binding : null;
}
