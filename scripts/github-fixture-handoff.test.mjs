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

function fixture({ policyError, transformPull = value => value, patch = samplePatch, observedHead = head } = {}) {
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
      id: 42, name: 'sandbox-check', app: { id: 50 }, status: 'completed', conclusion: 'success', head_sha: observedHead,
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
  return { run: args => runFixtureHandoff(args, { env, fetchImpl, clock: () => now }), paths };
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

test('policy 403 and 404 leave review ineligible despite a current PR, passing check, and observed patch', async t => {
  const path = await ledger(t);
  for (const policyError of [403, 404]) {
    const { run } = fixture({ policyError });
    const evidence = await run(['read', base, head]);
    assert.equal(evidence.reason, 'unknown-policy');
    assert.equal(evidence.handoffEligible, false);
    assert.equal(evidence.mergeAuthorized, false);
    assert.deepEqual(evidence.pull, { id: pull.id, number: 1, state: 'open', baseSha: base, headSha: head });
    assert.equal(evidence.ci, 'observed');
    assert.equal(evidence.checks, 1);
    assert.equal(evidence.patch, 'observed');
    assert.equal(evidence.requiredChecks.httpStatus, policyError);
    assert.deepEqual(await run(['request-changes', path, base, head, 'denied-command', 'Synthetic feedback']), evidence);
  }
  assert.deepEqual(inspect(path).attempts, []);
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
  assert.equal((await fixture({ observedHead: 'c'.repeat(40) }).run(request)).reason, 'stale-ci');
  assert.deepEqual(inspect(path).attempts, []);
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
