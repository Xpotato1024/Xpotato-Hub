import { win32 } from 'node:path';
import { verifyProviderOwnerBindingPolicy } from './provider-grant-directory-policy.mjs';
import { readProviderOwnerBindingSnapshot, readWindowsInstallProfile } from './provider-grant-directory-reader.mjs';
import { parseProviderOwnerBinding } from './provider-owner-binding.mjs';

const windowsTrustees = Object.freeze(['S-1-5-18', 'S-1-5-32-544']);

async function readProtectedSelector(applicationRoot, expectedOwnerSid, windowsOptions) {
  const result = await readProviderOwnerBindingSnapshot(applicationRoot, expectedOwnerSid, windowsOptions);
  if (!result || !verifyProviderOwnerBindingPolicy({
    protectedDirectory: applicationRoot, expectedOwnerSid, trustedSids: windowsTrustees,
  }, result.snapshot)) return null;
  return parseProviderOwnerBinding(result.bytes);
}

// Mirror the stock Inno shortcut and pin the selector to the OS install profile.
export async function readInstalledProviderSelector({ executable, dataPath }, windowsOptions) {
  if (!executable.endsWith('\\Xpotato\\hub\\xpotato-hub.exe')) return null;
  const profile = await readWindowsInstallProfile(windowsOptions);
  if (!profile) return null;
  const applicationRoot = win32.join(profile.localAppData, 'Xpotato', 'hub');
  const installedDataPath = win32.join(profile.localAppData, 'Xpotato', 'data', 'hub', 'tasks.json');
  if (executable !== win32.join(applicationRoot, 'xpotato-hub.exe') ||
      (dataPath !== undefined && dataPath !== installedDataPath)) return null;
  const selector = await readProvisionedSelector(profile, applicationRoot, windowsOptions);
  return selector && { ...selector, dataPath: installedDataPath };
}

// The external provisioner runs as the intended Windows owner. It resolves the
// same selector without relying on the location of its own Node executable.
export async function readProviderProvisioningSelector(windowsOptions) {
  const profile = await readWindowsInstallProfile(windowsOptions);
  if (!profile) return null;
  return readProvisionedSelector(profile, win32.join(profile.localAppData, 'Xpotato', 'hub'), windowsOptions);
}

async function readProvisionedSelector(profile, applicationRoot, windowsOptions) {
  const binding = await readProtectedSelector(applicationRoot, profile.ownerSid, windowsOptions);
  return binding ? { applicationRoot, expectedOwnerSid: profile.ownerSid, binding } : null;
}

// The launcher supplies the independently pinned application root and owner
// SID, and selects eligible tuples from its trusted enrollment/profile data.
// A returned selector grants no authority. The caller must still check live
// registration, execution context and operation-specific grants before use.
export async function readWindowsProviderOwnerBinding({ applicationRoot, expectedOwnerSid, enrolledTargets } = {},
  windowsOptions) {
  if (!Array.isArray(enrolledTargets) || enrolledTargets.length === 0) return null;
  const binding = await readProtectedSelector(applicationRoot, expectedOwnerSid, windowsOptions);
  return binding && enrolledTargets.some(target => target?.runnerId === binding.runnerId &&
    target.endpointId === binding.endpointId && target.profileId === binding.profileId) ? binding : null;
}
