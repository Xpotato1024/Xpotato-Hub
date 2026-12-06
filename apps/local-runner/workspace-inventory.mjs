import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, parse, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { validId } from './protocol.mjs';
import { httpsEndpoint } from './transport.mjs';

const WINDOWS = process.platform === 'win32';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu;
const unsafePath = () => new Error('Workspace inventory refused an unsafe or changed path');

export function runnerOutboxName({ url, fingerprint, ca }) {
  const identity = createHash('sha256').update(url + '\n' + fingerprint + '\n').update(ca).digest('hex');
  return 'outbox-' + identity + '.sqlite';
}

function localPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || /[\x00-\x1f\x7f]/u.test(value)) throw unsafePath();
  const path = WINDOWS ? value.replaceAll('/', '\\') : value;
  if (normalize(path) !== path || (WINDOWS && (!/^[a-z]:\\/iu.test(path)
    || /[:<>"|?*]|[ .](?:\\|$)/u.test(path.slice(2))
    || path.slice(3).split('\\').some((component) => DEVICE.test(component))))) throw unsafePath();
  return path;
}

// Node reports symlinks and junctions but does not expose all Windows reparse
// attributes. Probe with a fixed local command, passing the path only as data.
const windowsProbe = Buffer.from([
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  $target = $env:HUB_RUNNER_INVENTORY_PATH',
  '  $root = [IO.Path]::GetPathRoot($target)',
  "  if ([IO.DriveInfo]::new($root).DriveType -ne 'Fixed') { exit 1 }",
  '  $path = $root',
  "  foreach ($component in @('') + $target.Substring($root.Length).Split('\\')) {",
  "    if ($component) { $path = [IO.Path]::Combine($path, $component) }",
  '    try { $attrs = [IO.File]::GetAttributes($path) }',
  '    catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { break }',
  '    if ($attrs -band [IO.FileAttributes]::ReparsePoint) { exit 1 }',
  '  }',
  '  exit 0',
  '} catch { exit 1 }',
].join('\n'), 'utf16le').toString('base64');

function checkWindowsAttributes(path) {
  if (!WINDOWS) return;
  try {
    const systemRoot = localPath(process.env.SystemRoot);
    execFileSync(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', windowsProbe], {
        env: { SystemRoot: systemRoot, HUB_RUNNER_INVENTORY_PATH: path },
        stdio: 'ignore', windowsHide: true, timeout: 5000,
      });
  } catch {
    throw unsafePath();
  }
}

function inspect(path, type, { optional = false } = {}) {
  checkWindowsAttributes(path);
  const ancestors = [];
  for (let parent = dirname(path); parent !== path; parent = dirname(parent)) {
    ancestors.unshift(parent);
    if (dirname(parent) === parent) break;
  }
  for (const parent of ancestors) {
    if (!lstatSync(parent, { bigint: true }).isDirectory()) throw unsafePath();
  }
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: !optional });
  if (!stat) return null;
  if (!stat[type]() || stat.ino === 0n || (type === 'isFile' && stat.nlink !== 1n)
    || localPath(realpathSync.native(path)) !== path) throw unsafePath();
  return stat;
}

const identity = (stat) => stat && [stat.dev, stat.ino].join(':');
const version = (stat) => stat && [identity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
const inside = (root, path) => {
  const child = relative(root, path);
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
};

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

function readJournal(path, stat, attemptId) {
  if (!stat) return { journal: 'missing' };
  // Runner uses rollback-journal SQLite. Limit this diagnostic to a stable
  // main DB with no recovery sidecars.
  function checkSidecars() {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new Error('Runner journal is busy or unsupported');
    }
  }
  checkSidecars();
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
  // Immutable mode also prevents SQLite from creating sidecars if the journal
  // mode changes between the header check and SQLite opening the database.
  // It disables SQLite locking, so reject observed changes around the read.
  const uri = pathToFileURL(path);
  uri.searchParams.set('immutable', '1');
  const db = new DatabaseSync(uri.href, { readOnly: true, allowExtension: false });
  let record;
  try {
    checkSidecars();
    if (version(lstatSync(path, { bigint: true })) !== version(stat)) throw unsafePath();
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY;');
    record = readAttemptRecord(db, attemptId);
  } finally {
    db.close();
  }
  checkSidecars();
  if (version(inspect(path, 'isFile')) !== version(stat)) throw unsafePath();
  return record;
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
    const { workspaceRoot, stateDir, codexHome } = Object.fromEntries(['workspaceRoot', 'stateDir', 'codexHome']
      .map((name) => [name, localPath(config[name])]));
    if (parse(workspaceRoot).root === workspaceRoot || parse(stateDir).root === stateDir
      || [stateDir, codexHome].some((dir) => inside(dir, workspaceRoot) || inside(workspaceRoot, dir))
      || inside(workspaceRoot, path) || inside(codexHome, path)) throw unsafePath();
    const url = httpsEndpoint(config.url).origin;
    const ca = readLocalFile(localPath(config.caFile));
    const fingerprint = new X509Certificate(readLocalFile(localPath(config.certFile))).fingerprint256;
    return observe(workspaceRoot, stateDir, join(stateDir, runnerOutboxName({ url, fingerprint, ca })), attemptId);
  } catch {
    // Filesystem, SQLite and JSON exceptions may contain local paths or data.
    throw new Error('Workspace inventory unavailable: check the local Runner config, journal, and canonical paths');
  }
}
