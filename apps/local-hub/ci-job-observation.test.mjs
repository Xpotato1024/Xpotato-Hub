import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeCiJobObservation } from './ci-job-observation.mjs';

const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const checkUrl = 'https://api.github.com/repos/octo-org/octo-repo/check-runs/401';

function snapshot() {
  return {
    currentPr: {
      id: 202, number: 17, head: { sha, repo: { id: 102 } },
      base: { repo: { id: 101, full_name: 'octo-org/octo-repo' } },
    },
    latestRun: {
      id: 301, run_attempt: 2, workflow_id: 501, head_sha: sha,
      repository: { id: 101 },
      pull_requests: [{
        id: 202, number: 17, head: { sha, repo: { id: 102 } },
        base: { repo: { id: 101 } },
      }],
    },
    attemptJobs: {
      repo_id: 101, run_id: 301, run_attempt: 2,
      jobs: [{
        id: 307, run_id: 301, head_sha: sha, check_run_url: checkUrl,
        name: 'build', status: 'completed', conclusion: 'failure',
      }],
    },
    checkRead: {
      repo_id: 101,
      check_run: {
        id: 401, url: checkUrl, head_sha: sha, status: 'completed', conclusion: 'failure',
      },
    },
  };
}

const identity = {
  repo_id: '101', pr_id: '202', pr_number: 17, head_sha: sha,
  run_id: '301', run_attempt: 2, job_id: '307', check_run_id: '401',
};
const allowedJob = { ...identity, workflow_id: '501' };
const observation = {
  ...identity,
  job_status: 'completed', job_conclusion: 'failure',
  check_status: 'completed', check_conclusion: 'failure',
  classification: 'unknown',
};

test('projects a failed job from the exact attempt and separately read check run', () => {
  const input = snapshot();
  assert.deepEqual(normalizeCiJobObservation(input, 307), observation);
  assert.deepEqual(normalizeCiJobObservation(input, '307', allowedJob), {
    ...observation, classification: 'repairable',
  });
  assert.deepEqual(input, snapshot());
});

test('requires policy for this exact job and ignores classification in the snapshot', () => {
  const input = { ...snapshot(), verified: true, classification: 'repairable', allowedJob };
  assert.deepEqual(normalizeCiJobObservation(input, 307), observation);
  for (const mismatch of [
    { workflow_id: '502' }, { job_id: '308' }, { run_attempt: 1 }, { check_run_id: '402' },
  ]) {
    assert.deepEqual(normalizeCiJobObservation(input, 307, { ...allowedJob, ...mismatch }), observation);
  }
});

test('rejects a missing, ambiguous, stale, or cross-repository association', () => {
  const cases = {
    'no PR association': (s) => { s.latestRun.pull_requests = []; },
    'ambiguous PR association': (s) => { s.latestRun.pull_requests.push(s.latestRun.pull_requests[0]); },
    'wrong run repository': (s) => { s.latestRun.repository.id = 102; },
    'wrong linked PR repository': (s) => { s.latestRun.pull_requests[0].base.repo.id = 102; },
    'wrong PR ID': (s) => { s.latestRun.pull_requests[0].id = 203; },
    'wrong PR number': (s) => { s.latestRun.pull_requests[0].number = 18; },
    'old linked PR head': (s) => { s.latestRun.pull_requests[0].head.sha = otherSha; },
    'different run head': (s) => { s.latestRun.head_sha = otherSha; },
    'missing attempt provenance': (s) => { delete s.attemptJobs.run_attempt; },
    'newer upstream attempt': (s) => { s.latestRun.run_attempt = 3; },
    'wrong attempt repository': (s) => { s.attemptJobs.repo_id = 102; },
    'wrong attempt run': (s) => { s.attemptJobs.run_id = 302; },
    'wrong job ID': (s) => { s.attemptJobs.jobs[0].id = 308; },
    'ambiguous job ID': (s) => { s.attemptJobs.jobs.push(s.attemptJobs.jobs[0]); },
    'wrong job run': (s) => { s.attemptJobs.jobs[0].run_id = 302; },
    'wrong job attempt': (s) => { s.attemptJobs.jobs[0].run_attempt = 1; },
    'different job head': (s) => { s.attemptJobs.jobs[0].head_sha = otherSha; },
    'wrong check repository': (s) => { s.checkRead.repo_id = 102; },
    'wrong check ID': (s) => { s.checkRead.check_run.id = 402; },
    'different check head': (s) => { s.checkRead.check_run.head_sha = otherSha; },
    'successfully completed job': (s) => { s.attemptJobs.jobs[0].conclusion = 'success'; },
    'unfinished job': (s) => { s.attemptJobs.jobs[0].status = 'in_progress'; },
    'cancelled check': (s) => { s.checkRead.check_run.conclusion = 'cancelled'; },
    'unfinished check': (s) => { s.checkRead.check_run.status = 'queued'; },
    'unsafe numeric ID': (s) => { s.currentPr.id = Number.MAX_SAFE_INTEGER + 1; },
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const input = snapshot();
    mutate(input);
    assert.equal(normalizeCiJobObservation(input, 307, allowedJob), null, label);
  }
});

test('requires both check links to identify the exact official API resource', () => {
  for (const url of [
    undefined,
    checkUrl.replace('api.github.com', 'api.github.com.example.test'),
    checkUrl.replace('api.github.com', 'api.github.com:443'),
    checkUrl.replace('api.github.com', 'octo@api.github.com'),
    checkUrl.replace('https:', 'http:'),
    checkUrl.replace('octo-repo', 'other-repo'),
    checkUrl.replace('check-runs/', 'actions/jobs/'),
    checkUrl.replace('/401', '/402'),
    checkUrl.replace('/401', '/%34%30%31'),
    checkUrl.replace('/401', '/other/../401'),
    `${checkUrl}?`,
    `${checkUrl}#`,
    `${checkUrl}/`,
  ]) {
    const input = snapshot();
    input.attemptJobs.jobs[0].check_run_url = url;
    assert.equal(normalizeCiJobObservation(input, 307), null, String(url));
  }
  const input = snapshot();
  input.checkRead.check_run.url = checkUrl.replace('octo-repo', 'other-repo');
  assert.equal(normalizeCiJobObservation(input, 307), null);
});
