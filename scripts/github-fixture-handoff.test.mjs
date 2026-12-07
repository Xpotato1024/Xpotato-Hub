import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runFixtureHandoff } from './github-fixture-handoff.mjs';

const now = Date.UTC(2026, 11, 7);
const base = 'b'.repeat(40);
const head = 'a'.repeat(40);
const slug = 'Xpotato1024/hub-github-fixture';
const repo = { id: 1486670186, name: 'hub-github-fixture', private: false, visibility: 'public',
  owner: { id: 190472511, login: 'Xpotato1024' } };
const pull = { id: 5686533516, number: 1, title: 'Synthetic fixture', changed_files: 1, state: 'open',
  base: { repo, sha: base, ref: 'main' }, head: { repo, sha: head, ref: 'fixture' } };
const repoPath = '/repositories/' + repo.id;
const pullPath = repoPath + '/pulls/1';
const branchPath = '/repos/' + slug + '/branches/main';
const classicPath = branchPath + '/protection/required_status_checks';
const commitPath = repoPath + '/commits/' + head;
const samplePatch = '@@ -0,0 +1 @@\n+synthetic change';

function fixture({
  policyError, transformPull = value => value, patch = samplePatch, observedHead = head, conclusion = 'success',
} = {}) {
  const token = 'ghs_synthetic_fixture';
  const paths = [];
  const env = {
    HUB_GITHUB_CANARY_ENABLED: '1', HUB_GITHUB_LIVE_REVIEW_ENABLED: '1',
    HUB_GITHUB_INSTALLATION_ID: '10', HUB_GITHUB_TOKEN_INSTALLATION_ID: '10',
    HUB_GITHUB_REPOSITORY_ID: String(repo.id), HUB_GITHUB_OWNER_ID: String(repo.owner.id),
    HUB_GITHUB_INSTALLATION_TOKEN: token,
    HUB_GITHUB_TOKEN_EXPIRES_AT: new Date(now + 600_000).toISOString(),
  };
  const data = {
    '/installation/repositories': { total_count: 1, repositories: [repo] },
    [repoPath]: repo,
    [branchPath]: { name: 'main', commit: { sha: base }, protected: true },
    [classicPath]: { contexts: ['sandbox-check'], checks: [{ context: 'sandbox-check', app_id: 50 }] },
    ['/repos/' + slug + '/rules/branches/main']: [],
    [commitPath + '/check-suites']: { total_count: 1, check_suites: [{ id: 41 }] },
    [commitPath + '/check-runs']: { total_count: 1, check_runs: [{
      id: 42, name: 'sandbox-check', app: { id: 50 }, status: 'completed', conclusion, head_sha: observedHead,
    }] },
    [commitPath + '/statuses']: [],
    [pullPath + '/files']: [{ filename: 'integration-marker.txt', patch }],
  };
  const fetchImpl = async (url, options) => {
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    paths.push(url.pathname);
    if (url.pathname === pullPath) return Response.json(transformPull(pull, paths));
    if (url.pathname === classicPath && policyError) return Response.json({}, { status: policyError });
    assert.ok(Object.hasOwn(data, url.pathname), 'unexpected GitHub endpoint');
    return Response.json(data[url.pathname]);
  };
  return { run: args => runFixtureHandoff(args, { env, fetchImpl, clock: () => now }), paths, data, env };
}

function inspect(path) {
  const cli = fileURLToPath(new URL('./github-fixture-handoff.mjs', import.meta.url));
  return JSON.parse(execFileSync(process.execPath, [cli, 'inspect', path], { encoding: 'utf8' }));
}

async function ledger(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hub-github-handoff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture.sqlite');
  const cli = fileURLToPath(new URL('./github-fixture-handoff.mjs', import.meta.url));
  assert.equal(JSON.parse(execFileSync(process.execPath, [cli, 'init', path], { encoding: 'utf8' })).initialized, true);
  return path;
}

test('explicit human handoff creates one durable next attempt on the task read through Hub HTTP', async t => {
  const path = await ledger(t);
  const { run, paths } = fixture();
  const read = await run(['read', base, head]);
  assert.equal(read.handoffEligible, true);
  assert.equal(read.patch, 'observed');
  assert.equal(read.ci, 'observed');
  assert.deepEqual(inspect(path).attempts, []);

  const command = ['request-changes', path, base, head, 'human-command-1', 'Adjust the synthetic marker'];
  const competing = [...command.slice(0, 4), 'human-command-2', command[5]];
  const results = await Promise.all([run(command), fixture().run(competing)]);
  const winnerIndex = results.findIndex(result => result.status === 'pass');
  assert.ok(winnerIndex >= 0);
  const created = results[winnerIndex];
  assert.equal(results[1 - winnerIndex].reason, 'handoff-conflict');
  assert.equal(created.replay, false);
  assert.equal(created.mergeAuthorized, false);
  assert.equal(created.release.mode, 'human_direct');
  assert.equal(created.release.taskId, 'github-fixture-pr-1');
  assert.equal(created.attempt.taskId, created.release.taskId);
  assert.equal(created.attempt.prNumber, 1);
  assert.deepEqual([created.attempt.prId, created.attempt.baseSha, created.attempt.headSha], [String(pull.id), base, head]);
  assert.notEqual(created.attempt.attemptId, created.attempt.previousAttemptId);
  assert.equal(created.attempt.fence, 2);
  assert.equal(created.attempt.assignedTo, created.release.recipientId);
  assert.equal(created.attempt.executionStarted, false);
  assert.ok(!JSON.stringify(created).includes(command[5]));
  const winningCommand = [command, competing][winnerIndex];
  assert.deepEqual(await run(winningCommand), { ...created, replay: true });
  assert.equal((await run([...winningCommand.slice(0, 5), 'Changed feedback'])).reason, 'handoff-conflict');
  assert.deepEqual(inspect(path).attempts, [created.attempt]);
  assert.ok(paths.indexOf(commitPath + '/check-runs') < paths.indexOf(pullPath + '/files'));
});

function runInNewProcess(path, policyError) {
  const cli = new URL('./github-fixture-handoff.mjs', import.meta.url).href;
  const { data, env } = fixture({ policyError });
  data[pullPath] = pull;
  const program = `
    import { readFileSync } from 'node:fs';
    import { runFixtureHandoff } from ${JSON.stringify(cli)};
    const { data, env, now, classicPath, policyError, args } = JSON.parse(readFileSync(0, 'utf8'));
    const fetchImpl = async url => url.pathname === classicPath
      ? Response.json({}, { status: policyError })
      : Response.json(data[url.pathname]);
    console.log(JSON.stringify(await runFixtureHandoff(args, { env, fetchImpl, clock: () => now })));
  `;
  const input = JSON.stringify({ data, env, now, classicPath, policyError, args: ['run-next', path, base, head] });
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', program], { input, encoding: 'utf8' }));
}

test('policy 403 and 404 stay unknown while the scoped fixture returns a durable result without a merge grant', async t => {
  for (const policyError of [403, 404]) {
    const path = await ledger(t);
    const { run } = fixture({ policyError });
    const evidence = await run(['read', base, head]);
    assert.equal(evidence.reason, 'unknown-policy');
    assert.equal(evidence.status, 'fail');
    assert.equal(evidence.handoffEligible, true);
    assert.equal(evidence.mergeAuthorized, false);
    assert.deepEqual(evidence.pull, { id: pull.id, number: 1, state: 'open', baseSha: base, headSha: head });
    assert.equal(evidence.ci, 'observed');
    assert.equal(evidence.checks, 1);
    assert.equal(evidence.patch, 'observed');
    assert.equal(evidence.requiredChecks.httpStatus, policyError);
    const next = ['run-next', path, base, head];
    assert.equal((await run(next)).reason, 'handoff-unavailable');
    const command = ['request-changes', path, base, head, 'human-command', 'Synthetic feedback'];
    const queued = await run(command);
    assert.equal(queued.status, 'pass');
    assert.equal(queued.mergeAuthorized, false);
    assert.equal(queued.attempt.status, 'assigned');
    assert.equal(queued.attempt.executionStarted, false);
    assert.equal(queued.attempt.receipt, undefined);
    assert.deepEqual(queued.attempt.correctionEvidence, evidence);
    assert.equal((await fixture({ transformPull: (value, paths) => paths.includes(pullPath + '/files')
      ? { ...value, head: { ...value.head, sha: 'c'.repeat(40) } } : value })
      .run(next)).reason, 'stale-revision');
    assert.equal((await fixture({ patch: samplePatch + ' modified' }).run(next)).reason, 'handoff-evidence-changed');
    assert.deepEqual(inspect(path).attempts, [queued.attempt]);

    const executed = runInNewProcess(path, policyError);
    assert.equal(executed.status, 'pass');
    assert.equal(executed.replay, false);
    assert.equal(executed.mergeAuthorized, false);
    assert.equal(executed.receipt.taskId, queued.attempt.taskId);
    assert.equal(executed.receipt.attemptId, queued.attempt.attemptId);
    assert.equal(executed.receipt.fence, queued.attempt.fence);
    assert.equal(executed.receipt.profile, 'fixture-arithmetic');
    assert.deepEqual(executed.receipt.result, { status: 'completed', answer: 42 });
    assert.deepEqual(executed.receipt.evidence, evidence);
    const completed = { ...queued.attempt, status: 'completed', executionStarted: true, receipt: executed.receipt };
    assert.deepEqual(inspect(path).attempts, [completed]);
    assert.deepEqual(runInNewProcess(path, policyError), { ...executed, replay: true });
    assert.deepEqual(await run(command), { ...queued, attempt: completed, replay: true });
  }
});

test('wrong revision, wrong PR, a closing PR and missing patch cannot dispatch', async t => {
  const path = await ledger(t);
  const request = ['request-changes', path, base, head, 'denied-command', 'Synthetic feedback'];
  const stale = [...request];
  stale[3] = 'c'.repeat(40);
  assert.equal((await fixture().run(stale)).reason, 'stale-revision');
  assert.equal((await fixture({ transformPull: value => ({ ...value, id: 1 }) }).run(request)).reason, 'unexpected-pull');
  const closed = fixture({ transformPull: (value, paths) =>
    paths.includes(pullPath + '/files') ? { ...value, state: 'closed' } : value });
  assert.equal((await closed.run(request)).reason, 'stale-revision');
  assert.equal((await fixture({ patch: null }).run(request)).reason, 'unexpected-patch');
  assert.equal((await fixture({ patch: '@@ -0,0 +1,2 @@\n+incomplete' }).run(request)).reason, 'unexpected-patch');
  assert.equal((await fixture({ observedHead: 'c'.repeat(40) }).run(request)).reason, 'stale-ci');
  assert.deepEqual(inspect(path).attempts, []);
});

test('failed exact-head CI remains unproven for merge and is recorded for correction', async t => {
  const path = await ledger(t);
  const { run } = fixture({ conclusion: 'failure' });
  const queued = await run(['request-changes', path, base, head, 'human-command', 'Synthetic feedback']);
  assert.equal(queued.status, 'pass');
  assert.equal(queued.mergeAuthorized, false);
  assert.equal(queued.attempt.correctionEvidence.status, 'fail');
  assert.equal(queued.attempt.correctionEvidence.reason, 'required-checks-unproven');
  assert.deepEqual(queued.attempt.correctionEvidence.checkStatuses, ['failure']);
  const executed = await run(['run-next', path, base, head]);
  assert.equal(executed.status, 'pass');
  assert.equal(executed.receipt.evidence.reason, 'required-checks-unproven');
});

test('initialization is exclusive and request-changes rejects a different SQLite ledger', async t => {
  const path = await ledger(t);
  assert.equal((await runFixtureHandoff(['init', path])).reason, 'fixture-ledger-unavailable');
  const other = join(path, '..', 'other.sqlite');
  const db = new DatabaseSync(other);
  db.exec('CREATE TABLE unrelated (id INTEGER)');
  db.close();
  const result = await fixture().run(['request-changes', other, base, head, 'command', 'Synthetic feedback']);
  assert.equal(result.reason, 'fixture-ledger-unavailable');
  assert.deepEqual(inspect(path).attempts, []);
});
