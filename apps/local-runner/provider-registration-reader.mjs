import { X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { encodeWindowsProviderTarget, validCertificateFingerprint, validId } from './protocol.mjs';
import { identity, inspect, localPath } from './workspace-paths.mjs';

const sidecars = ['-wal', '-shm', '-journal'];

function queueIdentity(path, inspectPath) {
  return identity(inspectPath(path, 'isFile'));
}

function hasSidecar(path) {
  return sidecars.some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }));
}

function readActiveRow(path, fileId, runner, fingerprint, binding, queueId, inspectPath) {
  if (queueIdentity(path, inspectPath) !== fileId || hasSidecar(path)) return null;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (identity(stat) !== fileId || !stat.isFile() || stat.nlink !== 1n) return null;

    // The Hub uses rollback journals. Reject WAL before opening SQLite so a
    // read-only connection cannot create WAL shared-memory sidecars.
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.toString('latin1', 0, 16) !== 'SQLite format 3\0' || header[18] !== 1 || header[19] !== 1) return null;

    // Keep SQLite locking enabled. An immutable snapshot can miss revocation
    // and may read an inconsistent database while the Hub commits a change.
    const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    let row;
    try {
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY;');
      // Match storage.mjs's enrollment join, projecting only the fields used
      // here. openHub.status also reads review grants and checks task schema.
      row = db.prepare(`
        SELECT runner, fingerprint, state, cert_until AS certUntil
        FROM runners JOIN invitations USING (runner)
        WHERE runner = ? AND fingerprint = ? AND state = 'active'
        ${binding === undefined ? '' : 'AND windows_provider_target = ?'}
        ${queueId === undefined ? '' : 'AND EXISTS (SELECT 1 FROM correction_queue_identity WHERE singleton = 1 AND id = ?)'}
      `).get(runner, fingerprint, ...(binding === undefined ? [] : [binding]), ...(queueId === undefined ? [] : [queueId]));
    } finally {
      db.close();
    }
    return queueIdentity(path, inspectPath) === fileId && !hasSidecar(path) ? row : null;
  } finally {
    closeSync(fd);
  }
}

// Call from trusted launch code with the listener's canonical queue path and
// the same certificate bytes used for startup mTLS. The queue directory must
// be protected from untrusted writers. File identity checks detect observed
// replacement and do not substitute for directory permissions.
function createRegistrationReader({ dbPath, runner, fingerprint, certificate, queueId } = {},
  { clock = Date.now, inspectPath = inspect } = {}, binding) {
  let path;
  let fileId;
  let validFrom;
  let validTo;
  try {
    if (!validId(runner) || !validCertificateFingerprint(fingerprint) ||
        typeof clock !== 'function') return null;
    const cert = new X509Certificate(certificate);
    validFrom = Date.parse(cert.validFrom);
    validTo = Date.parse(cert.validTo);
    if (cert.fingerprint256 !== fingerprint || !Number.isSafeInteger(validFrom) ||
        !Number.isSafeInteger(validTo) || validFrom >= validTo) return null;
    path = localPath(dbPath);
    fileId = queueIdentity(path, inspectPath);
  } catch {
    return null;
  }

  return function readRegistrationStatus(key) {
    try {
      if (key?.runner !== runner || key?.fingerprint !== fingerprint) return null;
      const row = readActiveRow(path, fileId, runner, fingerprint, binding, queueId, inspectPath);
      const now = clock();
      if (row?.runner === runner && row.fingerprint === fingerprint && row.state === 'active' &&
          Number.isSafeInteger(now) && now >= 0 && now >= validFrom && now < validTo &&
          Number.isSafeInteger(row.certUntil) && now < row.certUntil) {
        return { runner, fingerprint, state: 'active' };
      }
    } catch {
      // An unavailable authority cannot confirm active registration.
    }
    return null;
  };
}

export function createProviderRegistrationReader(options, dependencies) {
  return createRegistrationReader(options, dependencies);
}

export function createRunnerObservationRegistrationReader(options, dependencies) {
  const { endpointId, profileId, fingerprint, queueId } = options;
  const binding = encodeWindowsProviderTarget(fingerprint, endpointId, profileId);
  if (!binding || typeof queueId !== 'string' || !/^[a-f0-9-]{36}$/u.test(queueId)) return null;
  return createRegistrationReader(options, dependencies, binding);
}

// Both IDs come from the trusted caller's expected target. The SQLite binding
// must match them and the pinned public certificate in the same active row.
export function createWindowsProviderTargetReader({ endpointId, profileId, ...options } = {}, dependencies) {
  const { runner, fingerprint } = options;
  const binding = encodeWindowsProviderTarget(fingerprint, endpointId, profileId);
  if (binding === null) return null;
  const read = createRegistrationReader(options, dependencies, binding);
  if (!read) return null;
  const key = { runner, fingerprint };
  return () => read(key) ? { runnerId: runner, endpointId, profileId, certificateFingerprint: fingerprint } : null;
}
