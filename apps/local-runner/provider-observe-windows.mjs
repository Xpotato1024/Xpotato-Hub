import { X509Certificate } from 'node:crypto';
import { win32 } from 'node:path';
import { createSecureContext } from 'node:tls';
import { observeRegisteredProvider } from '../codex-auth-preview/provider-registered-launch.mjs';
import { readRunnerProviderLaunchRecord } from '../local-hub/provider-launch-record.mjs';
import { verifyProviderArtifactPolicy, verifyProviderRunnerReferencesPolicy } from './provider-grant-directory-policy.mjs';
import { readProtectedRunnerReferences, readProviderArtifact, readWindowsProviderExecutionProfile } from './provider-grant-directory-reader.mjs';
import { readProviderProvisioningSelector } from './provider-owner-binding-windows.mjs';
import { createRunnerObservationRegistrationReader } from './provider-registration-reader.mjs';
import { createProtectedProviderGrantLookup } from './provider-setup-grants.mjs';
import { identity, inspect } from './workspace-paths.mjs';

const unavailable = () => new Error('Registered provider observation unavailable');
const referenceFields = ['schemaVersion', 'url', 'caFile', 'certFile', 'keyFile'];
const tlsFiles = ['caFile', 'certFile', 'keyFile'];
const trustedSids = Object.freeze(['S-1-5-18', 'S-1-5-32-544']);
const same = (left, right) => right && Object.keys(left).every(field => left[field] === right[field]);

export function isRunnerObservationProvider(provider) {
  return provider === 'google-antigravity' || provider === 'anthropic';
}

function canonicalPemPath(path) {
  return typeof path === 'string' && path.isWellFormed() && path.length < 260 &&
    /^[A-Z]:\\[^\\]/iu.test(path) && win32.normalize(path) === path &&
    !/[\x00-\x1f\x7f/:"<>|?*]/u.test(path.slice(2)) &&
    !path.slice(3).split('\\').some(part => !part || /[ .]$/u.test(part) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu.test(part));
}

export function parseRunnerProviderReferences(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 4096) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.schemaVersion !== 1 ||
        Object.keys(data).length !== referenceFields.length ||
        !referenceFields.every(field => Object.hasOwn(data, field)) ||
        text.replace(/"(?:[^"\\]|\\[\s\S])*"/gu, '').split(':').length !== referenceFields.length + 1 ||
        !tlsFiles.every(field => canonicalPemPath(data[field])) ||
        new Set(tlsFiles.map(field => data[field].toLowerCase())).size !== tlsFiles.length ||
        typeof data.url !== 'string' || !/^https:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(data.url) ||
        Number(data.url.split(':').at(-1)) > 65535) return null;
    return Object.freeze(data);
  } catch {
    return null;
  }
}

async function loadAuthority(input, {
  readProfile = readWindowsProviderExecutionProfile, readSelector = readProviderProvisioningSelector,
  readLaunch = readRunnerProviderLaunchRecord, readReferences = readProtectedRunnerReferences,
  readArtifact = readProviderArtifact, registrationReader = createRunnerObservationRegistrationReader,
  inspectFile = inspect,
} = {}) {
  const profile = await readProfile();
  if (!profile) throw unavailable();
  const selector = await readSelector();
  const applicationRoot = win32.join(profile.localAppData, 'Xpotato', 'hub');
  const { ownerSid: expectedOwnerSid } = profile;
  if (selector?.applicationRoot !== applicationRoot || selector.expectedOwnerSid !== expectedOwnerSid) throw unavailable();
  const protectedDirectory = win32.join(applicationRoot, 'provider-authority');
  const policy = { protectedDirectory, expectedOwnerSid, trustedSids };

  async function currentReferences() {
    const current = await readReferences(protectedDirectory, expectedOwnerSid);
    return current && verifyProviderRunnerReferencesPolicy(policy, current.snapshot)
      ? parseRunnerProviderReferences(current.bytes) : null;
  }

  async function artifact(path, { payload = false, privateFile = false, managed = false } = {}) {
    const result = await readArtifact(path, expectedOwnerSid, undefined, { payload });
    const artifactPolicy = { ...policy, protectedDirectory: win32.dirname(path) };
    if (!result || !verifyProviderArtifactPolicy(artifactPolicy, payload ? result.snapshot : result,
      win32.basename(path), { privateFile, managed })) throw unavailable();
    return payload ? result.bytes : true;
  }

  const refs = input === undefined ? await currentReferences() : parseRunnerProviderReferences(input);
  if (!refs) throw unavailable();
  const [ca, cert, key] = await Promise.all(tlsFiles.map(field =>
    artifact(refs[field], { payload: true, privateFile: field === 'keyFile' })));
  const runnerTls = { url: refs.url, ca, cert, key };
  new X509Certificate(ca);
  createSecureContext({ ca, cert, key });
  const fingerprint = new X509Certificate(cert).fingerprint256;
  const record = await readLaunch(selector, fingerprint);
  if (!record || !await artifact(record.queuePath)) throw unavailable();
  const { runnerId, endpointId, profileId, queueId, queuePath: dbPath, grantOwnerId } = record;
  const inspectPath = (path, kind, options) => inspectFile(path, kind, { ...options, windowsDirectory: profile.windowsDirectory });
  const makeRegistrationReader = (options, deps) => registrationReader(options, { ...deps, inspectPath });
  const registration = makeRegistrationReader({ dbPath, runner: runnerId, fingerprint, certificate: cert,
    queueId, endpointId, profileId });
  const registrationKey = { runner: runnerId, fingerprint };
  if (registration?.(registrationKey)?.state !== 'active') throw unavailable();

  async function readObservationAuthority() {
    const [launch, references, currentProfile] = await Promise.all([
      readLaunch(selector, fingerprint), currentReferences(), readProfile(),
    ]);
    return same(record, launch) && same(refs, references) && same(profile, currentProfile) && await artifact(dbPath) &&
      registration(registrationKey)?.state === 'active';
  }

  const expectedExecution = { executionIdentity: expectedOwnerSid, profileId,
    installMode: 'user', userDataDirectory: protectedDirectory };
  return { refs, makeRegistrationReader, inspectPath, verifyManaged: path => artifact(path, { managed: true }), config: {
    enabled: true, applicationRoot, expectedOwnerSid, protectedDirectory, expectedExecution,
    expectedIdentity: { ...expectedExecution, runnerId, endpointId, certificateFingerprint: fingerprint },
    runnerTls, dbPath, queueId, grantOwnerId,
    windowsDirectory: profile.windowsDirectory, userProfile: profile.userProfile,
    appData: profile.appData, localAppData: profile.localAppData,
    lookupProtectedGrant: createProtectedProviderGrantLookup(protectedDirectory, expectedOwnerSid),
    readObservationAuthority,
    // The coordinator selects and hashes the catalog binary at its managed path.
    readApprovedExecutable: () => null,
    verifyExistingExecutable: () => false,
  } };
}

export async function runWindowsProviderObservation(provider, { observe = observeRegisteredProvider, ...dependencies } = {}) {
  if (!isRunnerObservationProvider(provider) || process.platform !== 'win32' || process.arch !== 'x64') throw unavailable();
  try {
    const { config, makeRegistrationReader, inspectPath, verifyManaged } = await loadAuthority(undefined, dependencies);
    const dirs = [config.userProfile, config.appData, config.localAppData];
    const directoryIds = dirs.map(path => identity(inspectPath(path, 'isDirectory')));
    return await observe({
      ...config,
      async verifyProbeExecutable(path) {
        return await verifyManaged(path) &&
          dirs.every((dir, index) => directoryIds[index] === identity(inspectPath(dir, 'isDirectory')));
      },
    }, provider, { registrationReader: makeRegistrationReader, inspectPath });
  } catch {
    throw unavailable();
  }
}

// The provisioner publishes the returned metadata atomically. This writer
// validates existing protected files and never returns their contents.
export async function writeRunnerProviderReferences(input, dependencies) {
  try {
    const { refs } = await loadAuthority(input, dependencies);
    return Buffer.from(JSON.stringify(refs) + '\n', 'utf8');
  } catch {
    throw unavailable();
  }
}
