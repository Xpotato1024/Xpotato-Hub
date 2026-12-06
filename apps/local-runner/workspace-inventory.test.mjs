import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openOutbox } from './sqlite.mjs';
import { inventoryFromConfig, readAttemptRecord, runnerOutboxName } from './workspace-inventory.mjs';

// Public certificate for synthetic fixtures. Only its fingerprint is used.
const cert = '-----BEGIN CERTIFICATE-----\n' + [
  'MIIBoTCCAUegAwIBAgIUda1XOH4JctNLAnbIzNo8mQKewrkwCgYIKoZIzj0EAwIw',
  'JjEkMCIGA1UEAwwbd29ya3NwYWNlLWludmVudG9yeS1maXh0dXJlMB4XDTI2MTIw',
  'NjE0NDAwNloXDTI2MTIwNzE0NDAwNlowJjEkMCIGA1UEAwwbd29ya3NwYWNlLWlu',
  'dmVudG9yeS1maXh0dXJlMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEbxReK3fD',
  'ZaZ8p/gf62Y0RcMpX2mnC3lb5CoAYahtOyDq/XI3IivRLEIXdwit2Kvn8yrbTdK9',
  'zkixZ/bRL4QMqaNTMFEwHQYDVR0OBBYEFE04roKa762dp1TyxrLgThvWQ3bvMB8G',
  'A1UdIwQYMBaAFE04roKa762dp1TyxrLgThvWQ3bvMA8GA1UdEwEB/wQFMAMBAf8w',
  'CgYIKoZIzj0EAwIDSAAwRQIgbYOM9n+P3dzZ/4/RWkbG9pHedmyyyKi6PLi/+3l8',
  '4YICIQC7ltIubMxyzjMX9soMj/QgqSOW3rSOJsoyO3d0fUgo9g==',
].join('\n') + '\n-----END CERTIFICATE-----\n';
const cli = fileURLToPath(new URL('cli.mjs', import.meta.url));
const durableRoot = process.env.HUB_PILOT_TEST_ROOT;
const runCli = (path, ...args) => spawnSync(process.execPath, ['--no-warnings', cli, path, ...args], { encoding: 'utf8' });

test('inventory validates exactly one canonical Runner UUID before reading config', () => {
  const id = randomUUID();
  for (const invalid of ['../foreign', 'con', id.toUpperCase(), id + '\n']) {
    assert.throws(() => inventoryFromConfig(null, invalid), /lowercase Runner attempt UUID/u);
  }
  const failure = runCli('unreadable-private-config', 'workspace-inventory', '../foreign');
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /lowercase Runner attempt UUID/u);
  assert.equal(failure.stdout, '');
  assert.equal(runCli('unused', 'workspace-inventory', id, id).status, 1);
});

test('inventory uses the Runner outbox identity without changing the existing name', () => {
  assert.equal(runnerOutboxName({ url: 'https://example.invalid', fingerprint: 'AA:BB', ca: Buffer.from('ca') }),
    'outbox-1a1613ac411923984e5deabc2fcc52ee2e035a15eff35dc6e90d11bd7305d7c4.sqlite');
});

test('inventory reads only the selected attempt and treats pending results as local evidence', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE start_intents (attempt_id TEXT PRIMARY KEY); ' +
    'CREATE TABLE outbox (attempt_id TEXT PRIMARY KEY, envelope TEXT NOT NULL);');
  const id = randomUUID();
  assert.deepEqual(readAttemptRecord(db, id), { journal: 'no-attempt-record' });
  db.prepare('INSERT INTO start_intents VALUES (?)').run(id);
  assert.deepEqual(readAttemptRecord(db, id), { journal: 'start-intent' });
  assert.deepEqual(readAttemptRecord(db, randomUUID()), { journal: 'no-attempt-record' });
  const set = (result) => db.prepare('INSERT OR REPLACE INTO outbox VALUES (?, ?)').run(
    id, JSON.stringify({ workId: 'fixture', attemptId: id, result }),
  );
  set({ status: 'launch-failed' });
  assert.deepEqual(readAttemptRecord(db, id), { journal: 'result-pending', arithmeticResult: false });
  set({ status: 'matched', headSha: 'a'.repeat(40), dirty: false });
  assert.deepEqual(readAttemptRecord(db, id), { journal: 'result-pending', arithmeticResult: false });
  set({ status: 'completed', answer: 42 });
  assert.deepEqual(readAttemptRecord(db, id), { journal: 'result-pending', arithmeticResult: true });
  db.exec('DELETE FROM start_intents');
  assert.throws(() => readAttemptRecord(db, id), /Invalid Runner attempt record/u);
});

test('inventory observes one real attempt and distinguishes residual, unsupported and unsafe paths', {
  skip: !durableRoot && 'set HUB_PILOT_TEST_ROOT to a registered disposable root',
}, (t) => {
  assert.ok(isAbsolute(durableRoot));
  const parent = realpathSync.native(durableRoot);
  const root = mkdtempSync(join(parent, 'workspace-inventory-'));
  t.after(() => {
    assert.equal(realpathSync.native(root), root);
    rmSync(root, { recursive: true });
  });
  const workspaceRoot = join(root, 'jobs');
  const stateDir = join(root, 'state');
  const codexHome = join(root, 'codex-home');
  const foreign = join(root, 'foreign');
  for (const path of [workspaceRoot, stateDir, codexHome, foreign]) mkdirSync(path);
  const url = 'https://example.invalid';
  const certFile = join(root, 'cert.pem');
  const configPath = join(root, 'runner.json');
  writeFileSync(certFile, cert);
  const config = { workspaceRoot, stateDir, codexHome, url, certFile, caFile: certFile,
    keyFile: join(root, 'absent.key'), executable: join(root, 'absent.exe') };
  writeFileSync(configPath, JSON.stringify(config));
  const dbPath = join(stateDir, runnerOutboxName({
    url, fingerprint: new X509Certificate(cert).fingerprint256, ca: Buffer.from(cert),
  }));
  const [sum, uncertain, git, residual, missing, unsafe] = Array.from({ length: 6 }, () => randomUUID());
  const report = (id) => inventoryFromConfig(configPath, id);
  for (const id of [sum, uncertain, residual]) mkdirSync(join(workspaceRoot, id));
  writeFileSync(join(workspaceRoot, sum, '.gitignore'), 'ignored-sentinel\n');
  writeFileSync(join(workspaceRoot, sum, 'ignored-sentinel'), 'private-ignored-fixture');
  writeFileSync(join(workspaceRoot, sum, 'unknown-file'), 'private-unknown-fixture');
  writeFileSync(join(workspaceRoot, residual, 'residual-file'), 'private-residual-fixture');

  assert.equal(report(residual).journal, 'missing');
  assert.deepEqual(readdirSync(stateDir), []);
  const outbox = openOutbox(dbPath);
  try {
    for (const id of [sum, uncertain, git]) assert.equal(outbox.reserveStart(id), true);
    outbox.save({ workId: 'sum-fixture', attemptId: sum, result: { status: 'completed', answer: 42 } });
    outbox.save({ workId: 'git-fixture', attemptId: git,
      result: { status: 'matched', headSha: 'a'.repeat(40), dirty: false } });
  } finally {
    outbox.close();
  }
  const before = readFileSync(dbPath);
  assert.deepEqual(report(sum), {
    attemptId: sum, journal: 'result-pending', execution: 'not-verified', handoff: 'unproven',
    workspace: 'present-unverified', attemptEvidence: 'arithmetic-result',
    git: { verification: 'unsupported', ignored: 'unknown', untracked: 'unknown', detached: 'unknown', unpublished: 'unknown' },
  });
  const result = runCli(configPath, 'workspace-inventory', sum);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).attemptEvidence, 'arithmetic-result');
  assert.doesNotMatch(result.stdout + result.stderr, /fixture|sentinel|unknown-file|runner\.json/u);
  assert.equal(report(uncertain).execution, 'active-or-uncertain');
  assert.equal(report(uncertain).attemptEvidence, 'unknown');
  assert.equal(report(git).git.verification, 'unsupported');
  assert.equal(report(git).workspace, 'missing');
  assert.equal(report(residual).workspace, 'residual-unverified');
  assert.equal(report(missing).workspace, 'missing');
  assert.deepEqual(readFileSync(dbPath), before);
  assert.deepEqual(readdirSync(stateDir), [dbPath.slice(stateDir.length + 1)]);
  assert.equal(readFileSync(join(workspaceRoot, sum, 'ignored-sentinel'), 'utf8'), 'private-ignored-fixture');
  assert.equal(readFileSync(join(workspaceRoot, sum, 'unknown-file'), 'utf8'), 'private-unknown-fixture');

  // A well-formed empty Git worktree still has no Runner ownership record.
  const lookup = join(workspaceRoot, git);
  mkdirSync(join(lookup, '.git', 'objects'), { recursive: true });
  mkdirSync(join(lookup, '.git', 'refs'));
  writeFileSync(join(lookup, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(lookup, '.gitignore'), 'ignored-sentinel\n');
  writeFileSync(join(lookup, 'ignored-sentinel'), 'private-ignored-fixture');
  writeFileSync(join(lookup, 'unknown-file'), 'private-unknown-fixture');
  const foreignReport = report(git);
  assert.equal(foreignReport.workspace, 'present-unverified');
  assert.equal(foreignReport.git.verification, 'unsupported');
  assert.equal(foreignReport.git.ignored, 'unknown');
  assert.equal(foreignReport.git.untracked, 'unknown');
  assert.equal(readFileSync(join(lookup, 'ignored-sentinel'), 'utf8'), 'private-ignored-fixture');
  assert.equal(readFileSync(join(lookup, 'unknown-file'), 'utf8'), 'private-unknown-fixture');
  symlinkSync(foreign, join(workspaceRoot, unsafe), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => report(unsafe), /Workspace inventory unavailable/u);
  assert.deepEqual(readdirSync(foreign), []);
  writeFileSync(configPath, JSON.stringify({ ...config, workspaceRoot: foreign + '/.' }));
  assert.throws(() => report(sum), /Workspace inventory unavailable/u);
});
