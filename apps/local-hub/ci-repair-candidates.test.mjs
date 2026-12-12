import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { initializeCiRepairRecorder, recordCiRepairCandidate } from './ci-repair-candidates.mjs';
import { listCiRepairCandidates } from './ci-repair-candidates-db.mjs';

if (!isMainThread) {
  const db = new DatabaseSync(workerData.path);
  let result;
  try {
    initializeCiRepairRecorder(db);
    const gate = new Int32Array(workerData.gate);
    if (Atomics.add(gate, 0, 1) === 0) Atomics.wait(gate, 0, 1, 5000);
    else Atomics.notify(gate, 0);
    result = recordCiRepairCandidate(db, workerData.observation);
  } finally {
    db.close();
  }
  parentPort.postMessage(result);
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hub-ci-recorder-'));
  const path = join(directory, 'fixture.sqlite');
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true });
  });
  initializeCiRepairRecorder(db);
  const now = Date.now();
  const observation = {
    repo_id: '10', pr_id: '20', pr_number: 104,
    head_sha: 'a'.repeat(40), target_version: 'approval-1', run_id: '30', run_attempt: 1,
    job_id: '40', check_run_id: '50', observed_at: now, expires_at: now + 60_000,
    verified: true, job_status: 'completed', job_conclusion: 'failure',
    check_status: 'completed', check_conclusion: 'failure',
    classification: 'repairable',
  };
  db.prepare('INSERT INTO ci_targets VALUES (?, ?, ?, ?, ?, ?)').run(
    '10', '20', 104, observation.head_sha, observation.target_version, observation.expires_at,
  );
  db.prepare('INSERT INTO ci_run_bindings VALUES (?, ?, ?, ?, ?, ?)').run(
    '10', '20', '30', observation.target_version, 1, observation.expires_at,
  );
  return { db, path, observation };
}

if (isMainThread) {
  test('read-only candidate query checks the application ID and projects ordered records', (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    assert.throws(() => listCiRepairCandidates(db), /does not belong/);
    initializeCiRepairRecorder(db);
    const head = 'a'.repeat(40);
    const insert = db.prepare('INSERT INTO ci_repair_candidates VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run('10', '20', 104, head, '30', 1, '51', '41', 100, 101, 'repairable');
    insert.run('10', '20', 104, head, '30', 1, '50', '40', 100, 101, 'repairable');
    db.exec('PRAGMA query_only = ON');
    assert.deepEqual(listCiRepairCandidates(db).map(row => row.check_run_id), ['50', '51']);
    assert.deepEqual(listCiRepairCandidates(db, 1).map(row => ({ ...row })), [{
      repo_id: '10', pr_id: '20', pr_number: 104, head_sha: head, run_id: '30', run_attempt: 1,
      check_run_id: '50', job_id: '40', observed_at: 100, recorded_at: 101, classification: 'repairable',
    }]);
    for (const limit of [0, 1.5, 101, '1']) assert.throws(() => listCiRepairCandidates(db, limit), RangeError);
  });

  test('source candidate CLI reads an existing export without writable work files', (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'hub-ci-list-'));
    t.after(() => rmSync(directory, { recursive: true }));
    const path = join(directory, 'fixture #1.sqlite');
    const db = new DatabaseSync(path);
    try {
      initializeCiRepairRecorder(db);
      db.prepare('INSERT INTO ci_repair_candidates VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('10', '20', 104, 'a'.repeat(40), '30', 1, '50', '40', 100, 101, 'repairable');
    } finally {
      db.close();
    }
    const original = readFileSync(path);
    const cli = fileURLToPath(new URL('./list-ci-repair-candidates.mjs', import.meta.url));
    const invoke = (...args) => {
      const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', cli, ...args], {
        encoding: 'utf8', env: { ...process.env, TMP: path, TEMP: path, TMPDIR: path },
      });
      assert.ifError(result.error);
      return result;
    };

    const success = invoke(path, '1');
    assert.equal(success.status, 0, success.stderr);
    assert.deepEqual(JSON.parse(success.stdout).map(row => row.check_run_id), ['50']);
    const invalid = invoke(path, '1\n');
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.equal(invalid.stdout, '');
    const missing = invoke(join(directory, 'missing.sqlite'));
    assert.equal(missing.status, 1, missing.stderr);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /Could not list CI repair candidates from the existing database\./);
    assert.doesNotMatch(missing.stderr, /missing\.sqlite/);
    assert.deepEqual(readdirSync(directory), ['fixture #1.sqlite']);
    assert.deepEqual(readFileSync(path), original);

    const sidecar = `${path}-journal`;
    writeFileSync(sidecar, 'fixture journal');
    const busy = invoke(path);
    assert.equal(busy.status, 1, busy.stderr);
    assert.equal(busy.stdout, '');
    assert.deepEqual(readFileSync(sidecar, 'utf8'), 'fixture journal');
    assert.deepEqual(readFileSync(path), original);
  });

  test('initialization preserves unmarked databases with schema and empty databases with a foreign ID', (t) => {
    const db = new DatabaseSync(':memory:');
    const foreign = new DatabaseSync(':memory:');
    t.after(() => {
      db.close();
      foreign.close();
    });
    db.exec("CREATE TABLE unrelated (body TEXT); INSERT INTO unrelated VALUES ('keep');");
    const schema = db.prepare('SELECT * FROM main.sqlite_schema').all();
    const rows = db.prepare('SELECT * FROM unrelated').all();

    assert.throws(() => initializeCiRepairRecorder(db), /unrelated database/);
    assert.equal(db.prepare('PRAGMA main.application_id').get().application_id, 0);
    assert.deepEqual(db.prepare('SELECT * FROM main.sqlite_schema').all(), schema);
    assert.deepEqual(db.prepare('SELECT * FROM unrelated').all(), rows);

    foreign.exec('PRAGMA main.application_id = 1234');
    assert.throws(() => initializeCiRepairRecorder(foreign), /unrelated database/);
    assert.equal(foreign.prepare('PRAGMA main.application_id').get().application_id, 1234);
    assert.deepEqual(foreign.prepare('SELECT * FROM main.sqlite_schema').all(), []);
  });

  test('recording checks the database ID even when the recorder schema exists', (t) => {
    const { db, path, observation } = fixture(t);
    assert.equal(db.prepare('PRAGMA main.application_id').get().application_id, 0x43495250);
    db.exec('PRAGMA main.application_id = 1234');
    const before = readFileSync(path);
    assert.throws(() => recordCiRepairCandidate(db, observation), /does not belong/);
    assert.deepEqual(readFileSync(path), before);
  });

  test('malformed observations leave all database contents unchanged', (t) => {
    const { db, path, observation } = fixture(t);
    assert.equal(recordCiRepairCandidate(db, observation).status, 'created');
    const before = readFileSync(path);
    for (const change of [
      { repo_id: '1'.repeat(21) }, { pr_id: '020' }, { run_id: '30\n' },
      { job_id: '４０' }, { check_run_id: 50 }, { head_sha: `${observation.head_sha}\n` },
      { target_version: '' }, { target_version: 'a'.repeat(129) }, { target_version: 'approval-1\n' },
    ]) {
      assert.deepEqual(recordCiRepairCandidate(db, { ...observation, ...change }), {
        status: 'rejected', reason: 'ineligible-observation',
      });
    }
    assert.deepEqual(readFileSync(path), before);
  });

  test('recovers a lost response after reopening and preserves pending human review', (t) => {
    const { db, path, observation } = fixture(t);
    db.exec(`CREATE TABLE fixture_review (body TEXT, state TEXT);
      INSERT INTO fixture_review VALUES ('人間からの修正依頼', 'pending');`);
    const first = recordCiRepairCandidate(db, observation);
    const reopened = new DatabaseSync(path);
    try {
      assert.equal(first.status, 'created');
      assert.deepEqual(recordCiRepairCandidate(reopened, observation), { ...first, status: 'existing' });
      assert.deepEqual(recordCiRepairCandidate(reopened, observation), { ...first, status: 'existing' });
      assert.equal(recordCiRepairCandidate(reopened, { ...observation, job_id: '41' }).reason, 'identity-conflict');
      assert.equal(recordCiRepairCandidate(reopened, { ...observation, check_run_id: '51' }).reason, 'identity-conflict');
      assert.deepEqual(reopened.prepare('SELECT * FROM ci_repair_candidates').all(), [first.candidate]);
      assert.deepEqual({ ...reopened.prepare('SELECT * FROM fixture_review').get() }, { body: '人間からの修正依頼', state: 'pending' });
    } finally {
      reopened.close();
    }
  });

  test('rejects incomplete evidence and rechecks the current head and attempt', (t) => {
    const { db, observation } = fixture(t);
    for (const change of [
      { run_id: '31' }, { repo_id: '11' }, { pr_number: 105 }, { verified: false },
      { expires_at: observation.observed_at }, { classification: 'unknown' },
      { classification: 'infra' }, { classification: 'unavailable' },
      { job_conclusion: 'skipped' }, { job_status: 'in_progress' }, { check_conclusion: 'success' },
    ]) {
      assert.equal(recordCiRepairCandidate(db, { ...observation, ...change }).status, 'rejected');
    }
    db.exec('UPDATE ci_run_bindings SET valid_until = 0');
    assert.equal(recordCiRepairCandidate(db, observation).reason, 'noncurrent-binding');
    db.prepare('UPDATE ci_run_bindings SET valid_until = ?').run(observation.expires_at);
    assert.equal(db.prepare('SELECT count(*) AS count FROM ci_repair_candidates').get().count, 0);
    assert.equal(recordCiRepairCandidate(db, observation).status, 'created');
    db.exec('UPDATE ci_run_bindings SET run_attempt = 2');
    assert.equal(recordCiRepairCandidate(db, observation).reason, 'noncurrent-binding');
    assert.equal(recordCiRepairCandidate(db, { ...observation, run_attempt: 2, job_id: '41', check_run_id: '51' }).status, 'created');
    db.prepare("UPDATE ci_targets SET head_sha = ?, target_version = 'approval-2'").run('b'.repeat(40));
    assert.equal(recordCiRepairCandidate(db, { ...observation, run_attempt: 2 }).reason, 'noncurrent-binding');
    assert.equal(db.prepare('SELECT count(*) AS count FROM ci_repair_candidates').get().count, 2);
  });

  test('concurrent requests across SQLite connections record one candidate', async (t) => {
    const { db, path, observation } = fixture(t);
    const gate = new SharedArrayBuffer(4);
    const send = () => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { path, observation, gate } });
      let result;
      worker.once('message', (value) => { result = value; });
      worker.once('error', reject);
      worker.once('exit', (code) => {
        if (code === 0 && result) resolve(result);
        else reject(new Error(`Recorder worker exited with code ${code}`));
      });
    });
    const results = await Promise.all([send(), send()]);
    assert.deepEqual(results.map(({ status }) => status).sort(), ['created', 'existing']);
    assert.equal(db.prepare('SELECT count(*) AS count FROM ci_repair_candidates').get().count, 1);
  });
}
