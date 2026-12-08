import { X509Certificate } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { readProviderLaunchRecord } from './apps/local-hub/provider-launch-record.mjs';
import { createProviderObservationInbox } from './apps/local-hub/provider-observation-inbox.mjs';
import { validateInstalledProviderData } from './apps/local-hub/server.mjs';
import { verifyProviderArtifactPolicy } from './apps/local-runner/provider-grant-directory-policy.mjs';
import { readProviderArtifact } from './apps/local-runner/provider-grant-directory-reader.mjs';
import { readProviderProvisioningSelector } from './apps/local-runner/provider-owner-binding-windows.mjs';
import { readProtectedProviderGrantDeadlines, readProtectedProviderSetupDeadline } from './apps/local-runner/provider-setup-grants.mjs';
import { fail, validCertificateFingerprint, validId } from './apps/local-runner/protocol.mjs';
import { openExistingCorrectionQueue } from './apps/local-runner/storage.mjs';
import { createRunnerServer } from './apps/local-runner/transport.mjs';

const settingsFilename = 'provider-hub.json';
const fields = ['schemaVersion', 'webPort', 'registeredPort', 'serverKeyFile', 'serverCertFile',
  'queuePath', 'runnerId', 'certificateFingerprint'];
const trustedSids = Object.freeze(['S-1-5-18', 'S-1-5-32-544']);
const sidecars = ['-journal', '-wal', '-shm'];
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu;
const same = (left, right) => right && Object.keys(left).every(field => left[field] === right[field]);

const failures = {
  selector: 'OS-derived owner provisioning is unavailable.',
  settings: 'Protected provider-hub.json is missing, unsafe, or invalid.',
  ledger: 'The fixed Hub task ledger is missing, unsafe, or invalid.',
  launch: 'Protected launch authority does not match the configured Runner.',
  queue: 'The protected queue does not match an active enrollment or is unsafe to open.',
  tls: 'Protected loopback server TLS is missing, unsafe, or invalid.',
};

class ProvisioningError extends Error {}

export function msixHubFailureMessage(error) {
  return error instanceof ProvisioningError ? `HubBoot: ${error.message} No listeners started.` :
    'HubBoot: Loopback Hub startup or shutdown failed.';
}

async function requireProvisioning(stage, read) {
  try {
    const result = await read();
    if (result) return result;
  } catch {
    // Return only the fixed diagnostic, without input paths or TLS material.
  }
  throw new ProvisioningError(failures[stage]);
}

function canonicalFile(path) {
  return typeof path === 'string' && path.isWellFormed() && path.length < 260 &&
    /^[A-Za-z]:\\[^\\]/u.test(path) && win32.normalize(path) === path &&
    !/[\x00-\x1f\x7f/:"<>|?*]/u.test(path.slice(2)) &&
    path.slice(3).split('\\').every(part => part && !/[ .]$/u.test(part) && !reserved.test(part));
}

const validPort = port => Number.isInteger(port) && port >= 1024 && port <= 65535;

export function parseMsixHubSettings(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 4096) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.schemaVersion !== 1 ||
        Object.keys(data).length !== fields.length || !fields.every(field => Object.hasOwn(data, field)) ||
        text.replace(/"(?:[^"\\]|\\[\s\S])*"/gu, '').split(':').length !== fields.length + 1 ||
        !validPort(data.webPort) || !validPort(data.registeredPort) || data.webPort === data.registeredPort ||
        !validId(data.runnerId) || !validCertificateFingerprint(data.certificateFingerprint)) return null;
    const paths = [data.queuePath, data.serverKeyFile, data.serverCertFile];
    if (!paths.every(canonicalFile) || new Set(paths.map(path => path.toLowerCase())).size !== paths.length) return null;
    return Object.freeze(data);
  } catch {
    return null;
  }
}

// SQLite may create shared memory for a WAL database even on a read-only
// connection. Check the rollback header and file identity before opening it.
export function rollbackQueueIdentity(path, fs = { lstatSync, realpathSync, openSync, fstatSync, readSync, closeSync }) {
  const hasSidecar = () => sidecars.some(suffix => fs.lstatSync(path + suffix, { throwIfNoEntry: false }));
  const fileIdentity = stat => stat.isFile() && stat.ino !== 0n && stat.nlink === 1n ? `${stat.dev}:${stat.ino}` : null;
  const current = () => fileIdentity(fs.lstatSync(path, { bigint: true }));
  if (hasSidecar() || fs.realpathSync.native(path) !== path) return null;
  const identity = current();
  if (!identity) return null;
  const fd = fs.openSync(path, 'r');
  try {
    const header = Buffer.alloc(20);
    if (fileIdentity(fs.fstatSync(fd, { bigint: true })) !== identity ||
        fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.toString('latin1', 0, 16) !== 'SQLite format 3\0' || header[18] !== 1 || header[19] !== 1 ||
        current() !== identity || hasSidecar()) return null;
    return identity;
  } finally {
    fs.closeSync(fd);
  }
}

function validLoopbackCertificate(bytes, runnerFingerprint) {
  const cert = new X509Certificate(bytes);
  const now = Date.now();
  return Boolean(cert.checkIP('127.0.0.1')) && cert.fingerprint256 !== runnerFingerprint &&
    (cert.keyUsage === undefined || cert.keyUsage.includes('1.3.6.1.5.5.7.3.1')) &&
    Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo);
}

export async function prepareMsixHub({
  readSelector = readProviderProvisioningSelector, readArtifact = readProviderArtifact,
  validateLedger = validateInstalledProviderData, readLaunch = readProviderLaunchRecord,
  readQueueIdentity = rollbackQueueIdentity, openQueue = openExistingCorrectionQueue,
  verifyServerCertificate = validLoopbackCertificate, createTransport = createRunnerServer,
  readGrants = readProtectedProviderGrantDeadlines, readSetup = readProtectedProviderSetupDeadline,
} = {}) {
  const selector = await requireProvisioning('selector', readSelector);
  const { expectedOwnerSid, applicationRoot } = selector;
  const dataPath = win32.join(applicationRoot, '..', 'data', 'hub', 'tasks.json');
  const protectedDirectory = win32.join(applicationRoot, 'provider-authority');

  async function artifact(path, { payload = false, privateFile = false, managed = false } = {}) {
    const result = await readArtifact(path, expectedOwnerSid, undefined, { payload });
    const policy = { protectedDirectory: win32.dirname(path), expectedOwnerSid, trustedSids };
    if (!result || !verifyProviderArtifactPolicy(policy, payload ? result.snapshot : result,
      win32.basename(path), { privateFile, managed })) return null;
    return payload ? result.bytes : true;
  }

  const readSettings = async () => parseMsixHubSettings(await artifact(win32.join(protectedDirectory, settingsFilename), { payload: true }));
  const settings = await requireProvisioning('settings', readSettings);
  const { webPort, registeredPort, serverCertFile, serverKeyFile, queuePath, runnerId, certificateFingerprint: fingerprint } = settings;
  await requireProvisioning('ledger', async () => {
    if ([queuePath, serverCertFile, serverKeyFile].some(path => path.toLowerCase() === dataPath.toLowerCase()) ||
        !await artifact(dataPath, { managed: true })) return false;
    await validateLedger(dataPath);
    return true;
  });

  const expectedLaunch = { ...selector, fingerprint, queuePath };
  const record = await requireProvisioning('launch', () => selector.binding.runnerId === runnerId && readLaunch(expectedLaunch));
  const getQueueIdentity = async () => await artifact(queuePath) && readQueueIdentity(queuePath);
  const fileIdentity = await requireProvisioning('queue', getQueueIdentity);
  const tls = await requireProvisioning('tls', async () => {
    const [key, cert] = await Promise.all([
      artifact(serverKeyFile, { payload: true, privateFile: true }),
      artifact(serverCertFile, { payload: true }),
    ]);
    return key && cert && verifyServerCertificate(cert, fingerprint) ? { key, cert } : null;
  });

  const registration = { port: registeredPort };
  return {
    dataPath,
    port: webPort,
    settings: { registration, webOptions: { readOnly: true } },
    createListener,
  };

  function createListener() {
    let queue;
    try {
      if (readQueueIdentity(queuePath) !== fileIdentity) throw new Error();
      queue = openQueue(queuePath, { readOnly: true, initialize: false });
    } catch {
      throw new ProvisioningError(failures.queue);
    }
    async function currentRecord() {
      try {
        const [currentSelector, currentSettings, currentLaunch, identity] = await Promise.all([
          readSelector(), readSettings(), readLaunch(expectedLaunch), getQueueIdentity(),
        ]);
        if (currentSelector?.applicationRoot === applicationRoot && currentSelector.expectedOwnerSid === expectedOwnerSid &&
            same(selector.binding, currentSelector.binding) && same(settings, currentSettings) && same(record, currentLaunch) &&
            identity === fileIdentity && readQueueIdentity(queuePath) === fileIdentity &&
            queue.correctionQueueId() === record.queueId &&
            queue.readWindowsProviderEnrollmentForDisplay(runnerId, fingerprint, selector.binding) === 'active') return record;
      } catch {
        // Unavailable provisioning cannot confirm active registration.
      }
      inbox.clear();
      return null;
    }
    const isRegistered = (identity, target) => identity.fingerprint === fingerprint &&
      queue.isWindowsProviderRegistered(identity, runnerId, target);
    const inbox = createProviderObservationInbox({
      fingerprint, readLaunch: currentRecord, isRegistered,
      readGrants: (provider, launch) => readGrants(provider, launch, protectedDirectory),
    });
    let server;
    try {
      server = createTransport(queue, tls, {
        correctionOnly: true, providerOnly: true, providerObservation: inbox.receive,
        async checkProviderRegistration(identity) {
          if (identity.fingerprint !== fingerprint) fail(403, 'Runner is not authorized');
          const launch = await currentRecord();
          return launch !== null && isRegistered(identity, launch);
        },
      });
    } catch {
      queue.close();
      throw new ProvisioningError(failures.tls);
    }
    return {
      port: registeredPort, server,
      async checkStartupAuthority() { await requireProvisioning('queue', currentRecord); },
      startReconciliation() {}, // This bridge has no review intake.
      async readRegisteredProviderTarget() {
        const launch = await currentRecord();
        if (!launch) return null;
        const [observations, deadline] = await Promise.all([
          inbox.read(launch),
          readSetup('google-antigravity', launch, protectedDirectory).catch(() => undefined),
        ]);
        if (!await currentRecord()) return null;
        return { target: selector.binding, registration: 'active', observations: observations(),
          setupApprovedProvider: Number.isSafeInteger(deadline) && deadline > Date.now() ? 'google-antigravity' : undefined };
      },
      closeQueue() { inbox.clear(); queue.close(); },
    };
  }
}
