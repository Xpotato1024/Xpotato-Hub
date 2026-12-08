import { readWindowsProviderOwnerBinding } from './provider-owner-binding-windows.mjs';
import { createProviderRegistrationReader } from './provider-registration-reader.mjs';

// The trusted startup caller supplies one enrolled target and the same local
// queue and public Runner certificate it uses for registration. The binding
// file only selects that target. The returned reader supplies no grants.
// The second argument is for synthetic reader fixtures.
export async function assembleWindowsProviderRegistration({
  applicationRoot, expectedOwnerSid, enrolledTarget, dbPath, certificate, queueId,
} = {}, { windowsOptions, registrationReader = createProviderRegistrationReader, clock = Date.now } = {}) {
  if (!enrolledTarget) return null;
  const { runnerId, endpointId, profileId, certificateFingerprint } = enrolledTarget;
  const target = Object.freeze({ runnerId, endpointId, profileId, certificateFingerprint });
  const bindingOptions = { applicationRoot, expectedOwnerSid, enrolledTargets: [target] };
  if (!await readWindowsProviderOwnerBinding(bindingOptions, windowsOptions)) return null;

  const key = Object.freeze({ runner: runnerId, fingerprint: certificateFingerprint });
  const readRegistrationStatus = registrationReader({ dbPath, ...key, certificate,
    ...(queueId === undefined ? {} : { queueId, endpointId, profileId }),
  }, { clock });
  if (!readRegistrationStatus) return null;

  function readActiveTarget() {
    const status = readRegistrationStatus(key);
    return status?.state === 'active' && status.runner === key.runner && status.fingerprint === key.fingerprint
      ? target : null;
  }

  if (!readActiveTarget()) return null;
  async function readRegisteredTarget() {
    if (!await readWindowsProviderOwnerBinding(bindingOptions, windowsOptions)) return null;
    return readActiveTarget();
  }
  return Object.freeze({ readRegisteredTarget, readRegistrationStatus });
}
