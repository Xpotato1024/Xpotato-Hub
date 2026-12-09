import { createHash, X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { identity, inspect, localPath, version, workspaceDirectories } from './workspace-paths.mjs';
import { validId } from './protocol.mjs';
import { httpsEndpoint } from './transport.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const unsafePath = () => new Error('Unsafe or changed Runner path');

export function runnerOutboxName({ url, fingerprint, ca }) {
  const identity = createHash('sha256').update(url + '\n' + fingerprint + '\n').update(ca).digest('hex');
  return 'outbox-' + identity + '.sqlite';
}

function openChecked(path, stat) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  if (version(fstatSync(fd, { bigint: true })) === version(stat)) return fd;
  closeSync(fd);
  throw unsafePath();
}

function readLocalFile(path) {
  const stat = inspect(path, 'isFile');
  const fd = openChecked(path, stat);
  try {
    const data = readFileSync(fd);
    if (version(fstatSync(fd, { bigint: true })) !== version(stat)) throw unsafePath();
    return data;
  } finally {
    closeSync(fd);
  }
}

export function readAttemptRecord(db, attemptId) {
  const row = db.prepare(
    "SELECT EXISTS (SELECT 1 FROM start_intents WHERE attempt_id = ?) AS intent, " +
    "(SELECT CASE WHEN length(envelope) <= 4096 THEN envelope ELSE '' END FROM outbox WHERE attempt_id = ?) AS envelope",
  ).get(attemptId, attemptId);
  if (row.envelope === null) return { journal: row.intent ? 'start-intent' : 'no-attempt-record' };
  const envelope = JSON.parse(row.envelope);
  if (!row.intent || envelope?.attemptId !== attemptId || !validId(envelope.workId)
    || !envelope.result || typeof envelope.result.status !== 'string') {
    throw new Error('Invalid Runner attempt record');
  }
  const { status, answer } = envelope.result;
  // Some failure results also occur before mkdir or in another profile.
  const resultFields = Object.keys(envelope.result).length;
  const arithmeticResult = (status === 'completed' && resultFields === 2 && Number.isSafeInteger(answer)
    && Math.abs(answer) <= 8 * 9999) || (status === 'timed-out' && resultFields === 1);
  return { journal: 'result-pending', arithmeticResult };
}

function checkSidecars(path) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new Error('Runner journal is busy or unsupported');
  }
}

function readJournal(path, stat, attemptId) {
  // Runner uses rollback-journal SQLite. Even when the main DB is missing,
  // a sidecar means the journal state cannot be determined here.
  checkSidecars(path);
  if (!stat) return { journal: 'missing' };
  const fd = openChecked(path, stat);
  try {
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, header.length, 0) !== header.length
      || header.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0' || header[18] !== 1 || header[19] !== 1) {
      throw new Error('Runner journal format is unsupported');
    }
  } finally {
    closeSync(fd);
  }
  // Immutable mode prevents SQLite from creating sidecars during a racing
  // open. It bypasses locking, so these checks only detect observed changes.
  const uri = pathToFileURL(path);
  uri.searchParams.set('immutable', '1');
  const db = new DatabaseSync(uri.href, { readOnly: true, allowExtension: false });
  try {
    checkSidecars(path);
    if (version(lstatSync(path, { bigint: true })) !== version(stat)) throw unsafePath();
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY;');
    return readAttemptRecord(db, attemptId);
  } finally {
    db.close();
  }
}

function observe(workspaceRoot, stateDir, dbPath, attemptId) {
  const root = inspect(workspaceRoot, 'isDirectory');
  const state = inspect(stateDir, 'isDirectory');
  const db = inspect(dbPath, 'isFile', { optional: true });
  if (db && db.dev !== state.dev) throw unsafePath();
  const { journal, arithmeticResult } = readJournal(dbPath, db, attemptId);
  const candidate = join(workspaceRoot, attemptId);
  const folder = inspect(candidate, 'isDirectory', { optional: true });
  if (folder && folder.dev !== root.dev) throw unsafePath();

  let workspace = 'missing';
  // The journal does not bind the directory identity, even for an arithmetic
  // result. Observe only the candidate itself, never anything inside it.
  if (folder) workspace = ['missing', 'no-attempt-record'].includes(journal)
    ? 'residual-unverified' : 'present-unverified';
  if (version(folder) !== version(inspect(candidate, 'isDirectory', { optional: true }))
    || identity(root) !== identity(inspect(workspaceRoot, 'isDirectory'))
    || identity(state) !== identity(inspect(stateDir, 'isDirectory'))
    || version(db) !== version(inspect(dbPath, 'isFile', { optional: true }))) throw unsafePath();
  checkSidecars(dbPath);

  return {
    attemptId,
    journal,
    execution: journal === 'start-intent' ? 'active-or-uncertain' : 'not-verified',
    handoff: 'unproven',
    workspace,
    attemptEvidence: arithmeticResult ? 'arithmetic-result' : 'unknown',
    git: { verification: 'unsupported', ignored: 'unknown', untracked: 'unknown', detached: 'unknown', unpublished: 'unknown' },
  };
}

export function inventoryFromConfig(configPath, attemptId) {
  if (typeof attemptId !== 'string' || attemptId.length !== 36 || !UUID.test(attemptId)) {
    throw new Error('Expected a lowercase Runner attempt UUID');
  }
  try {
    const path = localPath(configPath);
    const config = JSON.parse(readLocalFile(path).toString('utf8').replace(/^\uFEFF/u, ''));
    const { workspaceRoot, stateDir } = workspaceDirectories(config, path).paths;
    const url = httpsEndpoint(config.url).origin;
    const ca = readLocalFile(localPath(config.caFile));
    const fingerprint = new X509Certificate(readLocalFile(localPath(config.certFile))).fingerprint256;
    return observe(workspaceRoot, stateDir, join(stateDir, runnerOutboxName({ url, fingerprint, ca })), attemptId);
  } catch {
    // Filesystem, SQLite and JSON exceptions may contain local paths or data.
    throw new Error('Workspace inventory unavailable: check the local Runner config, journal, and canonical paths');
  }
}
