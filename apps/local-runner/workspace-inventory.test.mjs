import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openOutbox } from './sqlite.mjs';
import { inventoryFromConfig, readAttemptRecord, runnerOutboxName } from './workspace-inventory.mjs';
import { workspaceAllocation } from './workspace-allocation.mjs';
import { launchCodex, runOnce } from './runner.mjs';
import { PROFILE, SCOPE, sumBrief } from './protocol.mjs';
import { openHub } from './storage.mjs';
import { watchRunner } from './watch.mjs';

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
const diskFixture = { skip: !durableRoot && 'set HUB_PILOT_TEST_ROOT to a registered disposable root' };
const runCli = (path, ...args) => spawnSync(process.execPath, ['--no-warnings', cli, path, ...args], { encoding: 'utf8' });

function assertUnavailable(configPath, id) {
  const result = runCli(configPath, 'workspace-inventory', id);
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), 'Workspace inventory unavailable: check the local Runner config, journal, and canonical paths');
}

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

function inventoryFixture(t) {
  assert.ok(isAbsolute(durableRoot));
  const parent = realpathSync.native(durableRoot);
  const root = mkdtempSync(join(parent, 'inv-'));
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
  return { config, configPath, dbPath, foreign };
}

test('workspace config reports a local capacity snapshot without creating state', diskFixture, (t) => {
  const { config, configPath } = inventoryFixture(t);
  const diagnose = () => runCli(configPath, 'workspace-config');
  const set = (options) => writeFileSync(configPath, JSON.stringify({ ...config, ...options }));
  const legacy = diagnose();
  assert.equal(legacy.status, 0, legacy.stderr);
  const report = JSON.parse(legacy.stdout);
  assert.equal(report.workspaceRoot, config.workspaceRoot);
  assert.equal(report.configuredBudgetBytes, null);
  assert.equal(report.budgetSatisfied, true);
  assert.equal(report.effectiveBudgetBytes, report.volumeAvailableBytes);
  assert.ok(report.volumeCapacityBytes >= report.volumeAvailableBytes);
  assert.doesNotMatch(legacy.stdout, /codex-home|cert\.pem|absent\.key/u);

  const impossible = Number.MAX_SAFE_INTEGER;
  set({ workspaceBudgetBytes: impossible });
  const insufficient = diagnose();
  assert.equal(insufficient.status, 1, insufficient.stderr);
  const rejected = JSON.parse(insufficient.stdout);
  assert.equal(rejected.budgetSatisfied, false);
  assert.equal(rejected.effectiveBudgetBytes, rejected.volumeAvailableBytes);
  for (const value of [-1, 1.5, null, '4294967296', impossible + 1]) {
    set({ workspaceBudgetBytes: value });
    const invalid = diagnose();
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /non-negative safe integer/u);
  }
  assert.deepEqual(readdirSync(config.stateDir), []);
  assert.deepEqual(readdirSync(config.workspaceRoot), []);
});

test('arithmetic admission stops before start and rechecks the attempt after acknowledgement', diskFixture, async (t) => {
  const { config, configPath, dbPath, foreign } = inventoryFixture(t);
  const attemptId = randomUUID();
  const task = { workId: 'fixture', attemptId, profile: PROFILE, scope: SCOPE, brief: sumBrief('1, 2'),
    startedAt: null, receipt: { status: 'claimed', requestId: attemptId, expectedRevision: 0, revision: 1 } };
  const outbox = openOutbox(dbPath);
  const actions = [];
  const request = (action) => {
    actions.push(action);
    if (action === 'claim') return task;
    if (action === 'start') {
      symlinkSync(foreign, join(config.workspaceRoot, attemptId), process.platform === 'win32' ? 'junction' : 'dir');
      return { startedAt: 1 };
    }
    return { workId: task.workId, attemptId, completedAt: 2 };
  };
  const run = (workspaceBudgetBytes) => {
    const allocation = workspaceAllocation({ ...config, workspaceBudgetBytes }, configPath);
    return runOnce(request, outbox, (assignment) => launchCodex(config, assignment, undefined, allocation),
      { beforeCodexStart: allocation.checkAttempt });
  };

  try {
    assert.deepEqual(await run(Number.MAX_SAFE_INTEGER), {
      state: 'waiting-for-workspace-capacity', workId: task.workId,
    });
    assert.deepEqual(actions.splice(0), ['claim']);
    assert.equal(outbox.hasStart(attemptId), false);
    assert.deepEqual(readdirSync(config.workspaceRoot), []);

    assert.equal(outbox.reserveStart(attemptId), true);
    assert.equal((await run(Number.MAX_SAFE_INTEGER)).state, 'start-uncertain');
    assert.deepEqual(actions.splice(0), ['claim']);
    outbox.ack(attemptId);
    const result = await run(0);
    assert.deepEqual(result, { state: 'returned', workId: task.workId, result: { status: 'launch-failed' } });
    assert.deepEqual(actions, ['claim', 'start', 'result']);
    assert.deepEqual(readdirSync(foreign), []);
    assert.deepEqual(readdirSync(config.workspaceRoot), [attemptId]);
  } finally {
    outbox.close();
  }
});

for (const resolution of ['recovered', 'expired', 'cancelled']) {
  test(`one watch loop polls arithmetic work through capacity wait (${resolution})`, diskFixture, async (t) => {
    const { config, configPath } = inventoryFixture(t);
    const due = Date.parse('2026-12-06T00:00:00Z');
    let now = due;
    let bavail = 1n;
    const allocation = workspaceAllocation({ ...config, workspaceBudgetBytes: 2 }, configPath, {
      statfs: () => ({ blocks: 10n, bavail, bsize: 1n }),
    });
    const hub = openHub(':memory:', () => now);
    const outbox = openOutbox(':memory:');
    t.after(() => { outbox.close(); hub.close(); });
    const identity = { fingerprint: 'fixture', validFrom: due - 1000, validTo: due + 60000 };
    hub.join(identity, hub.invite('fixture').token);
    hub.approve('fixture', identity.fingerprint);
    hub.createSchedule('capacity', 'fixture', new Date(due).toISOString(), '60');
    const [{ workId, latestStartMs }] = hub.tickSchedules();
    const actions = [];
    const claims = [];
    const reports = [];
    let launches = 0;
    const request = async (action, body) => {
      actions.push(action);
      if (action === 'claim') {
        const task = hub.claim(identity);
        claims.push(task);
        return task;
      }
      const args = [identity, body.workId, body.attemptId];
      return action === 'start' ? hub.start(...args) : hub.result(...args, body.result);
    };
    const launch = async ({ attemptId }) => {
      launches++;
      allocation.createAttempt(attemptId);
      return { status: 'completed', answer: 42 };
    };
    const controller = new AbortController();
    const { signal } = controller;
    const waitDelays = resolution === 'recovered' ? [1000, 2000, 4000, 8000, 10000, 10000] : [1000];
    let sleeps = 0;
    const outcome = await watchRunner(() => runOnce(request, outbox, launch, {
      signal, beforeCodexStart: allocation.checkAttempt,
    }), {
      signal,
      report: (report) => reports.push(report),
      sleep: async (delay) => {
        sleeps++;
        if (sleeps <= waitDelays.length) {
          assert.equal(delay, waitDelays[sleeps - 1]);
          assert.deepEqual(actions, Array(sleeps).fill('claim'));
          assert.deepEqual(claims.at(-1), claims[0]);
          assert.equal(claims[0].startedAt, null);
          assert.equal(outbox.hasStart(claims[0].attemptId), false);
          assert.deepEqual(outbox.pending(), []);
          assert.deepEqual(readdirSync(config.workspaceRoot), []);
          if (sleeps === waitDelays.length) {
            bavail = 2n;
            if (resolution === 'expired') now = latestStartMs + 1;
            if (resolution === 'cancelled') {
              hub.reconcile('fixture', workId, claims[0].attemptId, 'not-started-confirmed', 'Fixture cancelled');
            }
          }
        } else {
          assert.equal(delay, 1000);
          if (claims.at(-1) === null) controller.abort();
          else assert.equal(sleeps, waitDelays.length + 1);
        }
      },
    });
    assert.deepEqual(outcome, { state: 'stopped' });
    const [{ attemptId }] = claims;
    const [record] = hub.inspect().tasks;
    const waitReports = waitDelays.map((delayMs) => ({ state: 'waiting-for-workspace-capacity', workId, delayMs }));
    const waitClaims = Array(waitDelays.length).fill('claim');
    if (resolution === 'recovered') {
      assert.deepEqual(actions, [...waitClaims, 'claim', 'start', 'result', 'claim']);
      assert.deepEqual(claims.at(-2), claims[0]);
      assert.equal(launches, 1);
      assert.equal(record.startedAt, due);
      assert.deepEqual(record.result, { status: 'completed', answer: 42 });
      assert.deepEqual(reports, [...waitReports, { state: 'returned', workId, result: record.result }]);
      assert.deepEqual(readdirSync(config.workspaceRoot), [attemptId]);
    } else {
      assert.deepEqual(actions, [...waitClaims, 'claim']);
      assert.equal(claims.at(-1), null);
      assert.equal(launches, 0);
      assert.equal(record.startedAt, null);
      assert.equal(record.result, null);
      if (resolution === 'expired') assert.equal(record.expiredAtMs, latestStartMs + 1);
      else assert.equal(record.reconciliation?.disposition, 'not-started-confirmed');
      assert.deepEqual(reports, waitReports);
      assert.deepEqual(readdirSync(config.workspaceRoot), []);
    }
    assert.deepEqual(record.receipt, claims[0].receipt);
    assert.equal(outbox.hasStart(attemptId), false);
    assert.deepEqual(outbox.pending(), []);
  });
}

test('watch propagates Hub refusal, unreadable capacity and unsafe attempt paths', diskFixture, async (t) => {
  const { config, configPath } = inventoryFixture(t);
  const outbox = openOutbox(':memory:');
  t.after(() => outbox.close());
  const attemptId = randomUUID();
  const task = { workId: 'fixture', attemptId, profile: PROFILE, scope: SCOPE, brief: sumBrief('1, 2'),
    startedAt: null, receipt: { status: 'claimed', requestId: attemptId, expectedRevision: 0, revision: 1 } };
  const denied = Object.assign(new Error('fixture authorization refused'), { status: 403 });
  let reads = 0;
  const allocation = workspaceAllocation({ ...config, workspaceBudgetBytes: 2 }, configPath, {
    statfs: () => { reads++; throw new Error('fixture capacity unavailable'); },
  });
  const watch = (reply) => watchRunner(() => runOnce(async (action) => {
    assert.equal(action, 'claim');
    return reply();
  }, outbox, () => assert.fail('must not launch'), { beforeCodexStart: allocation.checkAttempt }), {
    sleep: () => assert.fail('must not retry'),
    report: () => assert.fail('must not report a capacity wait'),
  });
  await assert.rejects(watch(() => { throw denied; }), (error) => error === denied);
  assert.equal(reads, 0);
  await assert.rejects(watch(() => task), { status: 400, message: /capacity unavailable/u });
  assert.equal(reads, 1);
  mkdirSync(join(config.workspaceRoot, attemptId));
  await assert.rejects(watch(() => task), { status: 400, message: /Unsafe Runner workspace layout/u });
  assert.equal(reads, 1);
  assert.equal(outbox.hasStart(attemptId), false);
});

test('workspace allocation rejects aliases, overlap and Git checkouts, and creates a fresh attempt once', diskFixture, (t) => {
  const { config, configPath, foreign } = inventoryFixture(t);
  const allocate = (paths = {}) => workspaceAllocation({ ...config, ...paths }, configPath);
  const alias = join(foreign, 'workspace-alias');
  symlinkSync(config.workspaceRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const checkout = join(foreign, 'checkout');
  const jobs = join(checkout, 'jobs');
  mkdirSync(jobs, { recursive: true });
  writeFileSync(join(checkout, '.git'), 'gitdir: fixture\n');
  for (const paths of [
    { workspaceRoot: alias }, { workspaceRoot: jobs }, { workspaceRoot: config.stateDir },
    { workspaceRoot: foreign + '/.' }, { codexHome: join(config.workspaceRoot, 'home') },
    { keyFile: join(config.workspaceRoot, 'secret.pem') },
    { gitPreflight: { checkouts: { fixture: config.workspaceRoot } } },
  ]) assert.throws(() => allocate(paths).diagnose(), /Unsafe Runner workspace layout/u);
  const allocation = allocate();
  assert.throws(() => allocation.createAttempt('../foreign'), /Invalid attempt ID/u);
  const id = randomUUID();
  const path = allocation.createAttempt(id);
  assert.equal(path, join(config.workspaceRoot, id));
  assert.deepEqual(readdirSync(path), []);
  assert.throws(() => allocation.createAttempt(id), /Unsafe Runner workspace layout/u);
  assert.deepEqual(readdirSync(config.workspaceRoot), [id]);
});

test('inventory observes one real attempt and distinguishes residual, unsupported and unsafe paths', diskFixture, (t) => {
  const { config, configPath, dbPath, foreign } = inventoryFixture(t);
  const { workspaceRoot, stateDir } = config;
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

test('inventory CLI refuses equal, nested or aliased Runner state and Codex home paths', diskFixture, (t) => {
  const { config, configPath, dbPath, foreign } = inventoryFixture(t);
  const { codexHome, stateDir } = config;
  const id = randomUUID();
  openOutbox(dbPath).close();
  const before = readFileSync(dbPath);
  const stateUnderHome = join(codexHome, 'state');
  const homeUnderState = join(stateDir, 'home');
  mkdirSync(stateUnderHome);
  mkdirSync(homeUnderState);
  const dotCodex = join(codexHome, '.codex');
  mkdirSync(dotCodex);
  const sentinel = join(dotCodex, 'private.txt');
  writeFileSync(sentinel, 'private Codex fixture');
  const homeAlias = join(foreign, 'home-alias');
  symlinkSync(stateDir, homeAlias, process.platform === 'win32' ? 'junction' : 'dir');

  const overlaps = [
    { codexHome: stateDir },
    { stateDir: stateUnderHome },
    { codexHome: homeUnderState },
    { codexHome: homeAlias },
  ];
  for (const paths of overlaps) {
    writeFileSync(configPath, JSON.stringify({ ...config, ...paths }));
    assertUnavailable(configPath, id);
  }
  assert.deepEqual(readFileSync(dbPath), before);
  assert.deepEqual(readdirSync(stateUnderHome), []);
  assert.deepEqual(readdirSync(homeUnderState), []);
  assert.deepEqual(readdirSync(dotCodex), ['private.txt']);
  assert.equal(readFileSync(sentinel, 'utf8'), 'private Codex fixture');
});

test('inventory CLI refuses SQLite WAL mode even after the writer removes its sidecars', diskFixture, (t) => {
  const { config, configPath, dbPath } = inventoryFixture(t);
  openOutbox(dbPath).close();
  const db = new DatabaseSync(dbPath);
  try {
    assert.equal(db.prepare('PRAGMA journal_mode = WAL').get().journal_mode, 'wal');
  } finally {
    db.close();
  }
  const before = readFileSync(dbPath);
  assert.equal(before[18], 2);
  assert.equal(before[19], 2);
  assert.deepEqual(readdirSync(config.stateDir), [basename(dbPath)]);

  assertUnavailable(configPath, randomUUID());

  assert.deepEqual(readFileSync(dbPath), before);
  assert.deepEqual(readdirSync(config.stateDir), [basename(dbPath)]);
});

test('inventory CLI refuses each SQLite sidecar and leaves the original files intact', diskFixture, (t) => {
  const { config, configPath, dbPath } = inventoryFixture(t);
  openOutbox(dbPath).close();
  const before = readFileSync(dbPath);
  const id = randomUUID();
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = dbPath + suffix;
    const contents = Buffer.from('private sidecar fixture');
    writeFileSync(sidecar, contents);

    assertUnavailable(configPath, id);

    assert.deepEqual(readFileSync(dbPath), before);
    assert.deepEqual(readFileSync(sidecar), contents);
    assert.deepEqual(readdirSync(config.stateDir).sort(), [basename(dbPath), basename(sidecar)].sort());
    unlinkSync(sidecar);
  }

  unlinkSync(dbPath);
  const orphan = dbPath + '-journal';
  writeFileSync(orphan, 'orphaned journal fixture');
  assertUnavailable(configPath, id);
  assert.deepEqual(readdirSync(config.stateDir), [basename(orphan)]);
  assert.equal(readFileSync(orphan, 'utf8'), 'orphaned journal fixture');
});
