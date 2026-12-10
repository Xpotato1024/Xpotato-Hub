import assert from 'node:assert/strict';
import test from 'node:test';

import { readCiJobObservation } from './ci-observation-reader.mjs';

const root = '/repos/example/hub';
const prPath = root + '/pulls/103';
const runPath = root + '/actions/runs/42';
const checkPath = root + '/check-runs/81';
const jobsPath = (page) => runPath + '/attempts/1/jobs?per_page=100&page=' + page;
const head = 'a'.repeat(40);
const identity = {
  repo_id: '7',
  pr_id: '11',
  pr_number: 103,
  head_sha: head,
  run_id: '42',
  run_attempt: 1,
  job_id: '90',
  check_run_id: '81',
};
const failure = { status: 'completed', conclusion: 'failure' };
const checkUrl = 'https://api.github.com' + checkPath;
const selected = { ...failure, id: 90, run_id: 42, head_sha: head, check_run_url: checkUrl };

function fixture() {
  const pr = {
    id: 11,
    number: 103,
    base: { repo: { id: 7, full_name: 'example/hub' } },
    head: { sha: head },
  };
  const run = {
    id: 42,
    repository: { id: 7 },
    head_sha: head,
    pull_requests: [pr],
    run_attempt: 1,
    workflow_id: 19,
  };
  const check = { ...failure, id: 81, url: checkUrl, head_sha: head };
  const responses = new Map([
    [prPath, [pr, pr]],
    [runPath, [run, run]],
    [jobsPath(1), [{ total_count: 1, jobs: [selected] }]],
    [checkPath, [check]],
  ]);
  const reads = [];
  const normalized = [];
  const options = {
    owner: 'example',
    repo: 'hub',
    prNumber: 103,
    runId: 42,
    jobId: '90',
    async getJson(path) {
      reads.push(path);
      const response = responses.get(path)?.shift();
      if (response instanceof Error || response === undefined) {
        throw response ?? new Error('unexpected request: ' + path);
      }
      return structuredClone(response);
    },
    normalizeCiJobObservation(...args) {
      normalized.push(args);
      const policy = args[2];
      const approved = policy?.workflow_id === '19' &&
        Object.entries(identity).every(([key, value]) => policy[key] === value);
      return { ...identity, classification: approved ? 'repairable' : 'unknown' };
    },
  };
  return { options, responses, reads, normalized, pr, run, check };
}

test('verifies the association and omits the normalizer policy argument by default', async () => {
  const { options, reads, normalized, pr, run, check } = fixture();
  assert.deepEqual(await readCiJobObservation(options), {
    status: 'verified',
    observation: { ...identity, classification: 'unknown' },
  });
  assert.deepEqual(reads, [prPath, runPath, jobsPath(1), checkPath, prPath, runPath]);
  assert.deepEqual(normalized, [[{
    currentPr: pr,
    latestRun: run,
    attemptJobs: { repo_id: '7', run_id: '42', run_attempt: 1, jobs: [selected] },
    checkRead: { repo_id: '7', check_run: check },
  }, '90']]);
});

test('forwards the explicit trusted policy unchanged', async () => {
  const { options, normalized } = fixture();
  options.allowedJob = Object.freeze({ ...identity, workflow_id: '19' });
  assert.deepEqual(await readCiJobObservation(options), {
    status: 'verified',
    observation: { ...identity, classification: 'repairable' },
  });
  assert.equal(normalized[0][2], options.allowedJob);
});

test('rejects same-head rerun drift after reading the check', async () => {
  const { options, responses, run, normalized } = fixture();
  responses.set(runPath, [run, { ...run, run_attempt: 2 }]);
  assert.deepEqual(await readCiJobObservation(options), { status: 'stale' });
  assert.deepEqual(normalized, []);
});

test('rejects a missing workflow ID in the latest run even with an empty jobs page', async () => {
  const { options, responses, reads, normalized, run } = fixture();
  delete run.workflow_id;
  responses.set(jobsPath(1), [{ total_count: 0, jobs: [] }]);
  assert.deepEqual(await readCiJobObservation(options), { status: 'invalid' });
  assert.deepEqual(reads, [prPath, runPath]);
  assert.deepEqual(normalized, []);
});

test('rejects a malformed workflow ID in the final run as invalid', async () => {
  const { options, responses, reads, normalized, run } = fixture();
  responses.set(runPath, [run, { ...run, workflow_id: '019' }]);
  assert.deepEqual(await readCiJobObservation(options), { status: 'invalid' });
  assert.deepEqual(reads, [prPath, runPath, jobsPath(1), checkPath, prPath, runPath]);
  assert.deepEqual(normalized, []);
});

test('rejects a valid workflow ID change on the same head and attempt as stale', async () => {
  const { options, responses, reads, normalized, run } = fixture();
  responses.set(runPath, [run, { ...run, workflow_id: '20' }]);
  assert.deepEqual(await readCiJobObservation(options), { status: 'stale' });
  assert.deepEqual(reads, [prPath, runPath, jobsPath(1), checkPath, prPath, runPath]);
  assert.deepEqual(normalized, []);
});

test('returns missing after rechecking the PR and run for a complete empty list', async () => {
  const { options, responses, reads } = fixture();
  responses.set(jobsPath(1), [{ total_count: 0, jobs: [] }]);
  assert.deepEqual(await readCiJobObservation(options), { status: 'missing' });
  assert.deepEqual(reads, [prPath, runPath, jobsPath(1), prPath, runPath]);
});

test('rejects a mismatched job URL before asking for a check', async () => {
  const { options, responses, reads } = fixture();
  responses.set(jobsPath(1), [{
    total_count: 1,
    jobs: [{ ...selected, check_run_url: checkUrl + '?extra=1' }],
  }]);
  assert.deepEqual(await readCiJobObservation(options), { status: 'invalid' });
  assert.deepEqual(reads, [prPath, runPath, jobsPath(1)]);
});

test('rejects a mismatched URL in the authoritative check response', async () => {
  const { options, responses, check, normalized } = fixture();
  responses.set(checkPath, [{ ...check, url: checkUrl + '/other' }]);
  assert.deepEqual(await readCiJobObservation(options), { status: 'invalid' });
  assert.deepEqual(normalized, []);
});

const firstPage = [
  selected,
  ...Array.from({ length: 99 }, (_, index) => ({ ...selected, id: 100 + index })),
];

test('validates every page even when the selected job is on the first page', async () => {
  const { options, responses, reads } = fixture();
  responses.set(jobsPath(1), [{ total_count: 101, jobs: firstPage }]);
  responses.set(jobsPath(2), [{ total_count: 101, jobs: [{ ...selected, id: 200 }] }]);
  assert.equal((await readCiJobObservation(options)).status, 'verified');
  assert.deepEqual(reads, [prPath, runPath, jobsPath(1), jobsPath(2), checkPath, prPath, runPath]);
});

test('rejects over-limit, incomplete, conflicting and duplicate pages', async () => {
  for (const [first, second] of [
    [{ total_count: 1001, jobs: firstPage }, undefined],
    [{ total_count: 101, jobs: firstPage }, { total_count: 101, jobs: [] }],
    [{ total_count: 101, jobs: firstPage }, { total_count: 102, jobs: [selected] }],
    [{ total_count: 101, jobs: firstPage }, { total_count: 101, jobs: [selected] }],
  ]) {
    const { options, responses, reads, normalized } = fixture();
    responses.set(jobsPath(1), [first]);
    if (second) responses.set(jobsPath(2), [second]);
    assert.deepEqual(await readCiJobObservation(options), { status: 'invalid' });
    assert.deepEqual(reads, [prPath, runPath, jobsPath(1), ...(second ? [jobsPath(2)] : [])]);
    assert.deepEqual(normalized, []);
  }
});

test('fails closed when a later page is unavailable', async () => {
  const { options, responses, reads, normalized } = fixture();
  responses.set(jobsPath(1), [{ total_count: 101, jobs: firstPage }]);
  responses.set(jobsPath(2), [new Error('private upstream details')]);
  assert.deepEqual(await readCiJobObservation(options), { status: 'unavailable' });
  assert.deepEqual(reads, [prPath, runPath, jobsPath(1), jobsPath(2)]);
  assert.deepEqual(normalized, []);
});
