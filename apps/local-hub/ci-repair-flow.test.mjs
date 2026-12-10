import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeCiJobObservation } from './ci-job-observation.mjs';
import { initializeCiRepairRecorder, recordCiRepairCandidate } from './ci-repair-candidates.mjs';

test('records a synthetic GitHub job as a durable repair candidate after fixture approval', async (t) => {
  const sha = 'a'.repeat(40);
  const api = 'https://api.github.com/repos/fixture-owner/fixture-repo';
  const checkUrl = `${api}/check-runs/401`;
  const pr = {
    id: 202, number: 17, head: { sha },
    base: { repo: { id: 101, full_name: 'fixture-owner/fixture-repo' } },
  };
  const responses = new Map([
    [`${api}/pulls/17`, pr],
    [`${api}/actions/runs/301`, {
      id: 301, run_attempt: 2, workflow_id: 501, head_sha: sha,
      repository: { id: 101 }, pull_requests: [pr],
    }],
    [`${api}/actions/runs/301/attempts/2/jobs`, {
      total_count: 1,
      jobs: [{
        id: 307, run_id: 301, head_sha: sha, check_run_url: checkUrl,
        status: 'completed', conclusion: 'failure',
      }],
    }],
    [checkUrl, {
      id: 401, url: checkUrl, head_sha: sha, status: 'completed', conclusion: 'failure',
    }],
  ]);
  const fakeFetch = async (url, options) => {
    assert.deepEqual(options, { method: 'GET' });
    assert.ok(responses.has(url), `Unexpected or repeated fixture read: ${url}`);
    const body = responses.get(url);
    responses.delete(url);
    return { json: async () => structuredClone(body) };
  };
  const read = async (url) => (await fakeFetch(url, { method: 'GET' })).json();
  const currentPr = await read(`${api}/pulls/17`);
  const latestRun = await read(`${api}/actions/runs/301`);
  const { jobs, total_count: totalCount } = await read(`${api}/actions/runs/${latestRun.id}/attempts/${latestRun.run_attempt}/jobs`);
  assert.equal(jobs.length, totalCount);
  const checkRun = await read(jobs[0].check_run_url);
  assert.equal(responses.size, 0);

  const identity = {
    repo_id: '101', pr_id: '202', pr_number: 17, head_sha: sha,
    run_id: '301', run_attempt: 2, job_id: '307', check_run_id: '401',
  };
  const observation = normalizeCiJobObservation({
    currentPr, latestRun,
    attemptJobs: { repo_id: 101, run_id: latestRun.id, run_attempt: latestRun.run_attempt, jobs },
    checkRead: { repo_id: 101, check_run: checkRun },
  }, '307', { ...identity, workflow_id: '501' });
  assert.equal(observation?.classification, 'repairable');

  const directory = mkdtempSync(join(tmpdir(), 'hub-ci-repair-flow-'));
  const path = join(directory, 'fixture.sqlite');
  t.after(() => { rmSync(path, { force: true }); rmdirSync(directory); });
  const now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const expiresAt = now + 60_000;
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
    initializeCiRepairRecorder(db);
    assert.deepEqual(recordCiRepairCandidate(db, observation), {
      status: 'rejected', reason: 'ineligible-observation',
    });
    // この承認と鮮度の証跡はテスト専用。
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO ci_targets VALUES (?, ?, ?, ?, ?, ?)').run(
      '101', '202', 17, sha, 'fixture-approval', expiresAt,
    );
    db.prepare('INSERT INTO ci_run_bindings VALUES (?, ?, ?, ?, ?, ?)').run(
      '101', '202', '301', 'fixture-approval', 2, expiresAt,
    );
    db.exec('COMMIT');
    const approved = {
      ...observation, verified: true, target_version: 'fixture-approval',
      observed_at: now, expires_at: expiresAt,
    };
    assert.equal(recordCiRepairCandidate(db, approved).status, 'created');
    assert.equal(recordCiRepairCandidate(db, {
      ...approved, job_id: '308', check_run_id: '402',
    }).status, 'created');
  } finally {
    db.close();
  }
  const first = { ...identity, observed_at: now, recorded_at: now, classification: 'repairable' };
  const second = { ...first, job_id: '308', check_run_id: '402' };
  const reopened = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = reopened.prepare('SELECT * FROM ci_repair_candidates ORDER BY check_run_id').all();
    assert.deepEqual(rows.map((row) => ({ ...row })), [first, second]);
  } finally { reopened.close(); }

  const cli = fileURLToPath(new URL('./list-ci-repair-candidates.mjs', import.meta.url));
  const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  const filesBefore = readdirSync(directory).sort();
  assert.deepEqual(filesBefore, ['fixture.sqlite']);
  const bounded = runCli(path, '1');
  assert.equal(bounded.status, 0, bounded.stderr);
  assert.deepEqual(JSON.parse(bounded.stdout), [first]);

  const defaultLimit = runCli(path);
  assert.equal(defaultLimit.status, 0, defaultLimit.stderr);
  assert.deepEqual(JSON.parse(defaultLimit.stdout), [first, second]);
  assert.deepEqual(readdirSync(directory).sort(), filesBefore);

  const invalid = runCli(path, '101');
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.equal(invalid.stdout, '');

  const missing = runCli(join(directory, 'missing.sqlite'));
  assert.ifError(missing.error);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  const stderr = missing.stderr.replace(
    /^\(node:\d+\) ExperimentalWarning: (?:SQLite is|Single executable application is|Single executable applications are) an experimental feature and might change at any time\r?\n(?:\(Use `[^`\r\n]+ --trace-warnings \.\.\.` to show where the warning was created\)\r?\n)?/gm,
    '',
  );
  assert.deepEqual(
    stderr.replace(/\r?\n$/, '').split(/\r?\n/),
    ['Could not list CI repair candidates from the existing database.'],
  );
  assert.deepEqual(readdirSync(directory).sort(), filesBefore);
});

test('rejects a closed WAL-mode export without creating source sidecars', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hub-ci-repair-wal-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.sqlite');
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare('PRAGMA journal_mode = WAL').get().journal_mode, 'wal');
    initializeCiRepairRecorder(db);
  } finally {
    db.close();
  }

  const filesBefore = readdirSync(directory).sort();
  assert.deepEqual(filesBefore, ['fixture.sqlite']);
  const cli = fileURLToPath(new URL('./list-ci-repair-candidates.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, path], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Could not list CI repair candidates from the existing database\./);
  assert.deepEqual(readdirSync(directory).sort(), filesBefore);
});
