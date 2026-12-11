import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { link, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createGitHubReviewReader, createOverviewRequestHandler } from '../../project-overview/server.mjs';
import { launchBrowser } from '../../scripts/readability-browser.mjs';
import { openHub } from '../local-runner/storage.mjs';
import { CORRECTION_PROFILE } from '../local-runner/git-contract.mjs';
import { initReviewIntake, createReviewIntake } from './review-intake.mjs';
import { createServer } from './server.mjs';
import { viewRejection } from './tailnet-view.mjs';
import { createSupervisedCorrection } from './supervised-correction.mjs';

const taskId = 'review-task';
const reviewRepo = 'fixture-owner/review';
const operatorKey = 'f'.repeat(64);
const baseSha = 'b'.repeat(40);
const headSha = 'a'.repeat(40);
const scope = { taskId, baseSha, headSha };
const feedback = '  スマホでここが見づらい\n';
const supplement = {
  source: { kind: 'human-clarification', reference: 'レビュー会話 1', evidence: '幅 390px で保存ボタンが画面外' },
  interpretation: '修正メモ欄の保存ボタンの配置を確認する', unresolved: [],
};

async function fixture(t, { app = false } = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'hub-intake-'));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const path = join(temp, 'intake.db');
  initReviewIntake(path);
  const dataPath = join(temp, 'tasks.json');
  const at = '2026-01-01T00:00:00.000Z';
  const sourceUrl = `https://github.com/${reviewRepo}/pull/7`;
  const task = {
    id: taskId, project: 'Hub', title: '画面レビュー', status: '未確認', nextAction: 'レビュー',
    owner: 'Owner', deadline: null, updatedAt: at, verifiedAt: null, sourceUrl,
    progressThread: null, progressRef: null, notes: '', completionNote: '',
  };
  await writeFile(dataPath, JSON.stringify({
    schemaVersion: 1, revision: 1, seededAt: at, updatedAt: at, sourceNote: 'Fixture', sourceThread: null,
    tasks: [task, { ...task, id: 'other-task' }], history: [],
  }));
  const observation = {
    status: 'no-checks', number: 7, title: '架空の変更', repository: reviewRepo, repositoryId: 20,
    installationId: 10, ownerId: 30, pullId: 40, pullState: 'open', baseRef: 'main',
    baseSha, headRef: 'topic', headSha, checks: [],
  };
  let beforeObserve;
  let failApp;
  const repo = { id: 20, owner: { id: 30, login: 'fixture-owner' }, name: 'review' };
  const appReader = app && createGitHubReviewReader({
    HUB_GITHUB_LIVE_REVIEW_ENABLED: '1', HUB_GITHUB_CANARY_ENABLED: '1',
    HUB_GITHUB_INSTALLATION_ID: '10', HUB_GITHUB_REPOSITORY_ID: '20', HUB_GITHUB_OWNER_ID: '30',
    HUB_GITHUB_TOKEN_INSTALLATION_ID: '10', HUB_GITHUB_INSTALLATION_TOKEN: 'ghs_fixture',
    HUB_GITHUB_TOKEN_EXPIRES_AT: new Date(Date.now() + 3_600_000).toISOString(),
  }, async url => {
    const failure = failApp?.(url.pathname);
    if (failure === 'timeout') throw new DOMException('Fixture timed out', 'TimeoutError');
    if (failure) return new Response(null, { status: failure });
    switch (url.pathname.split('/').at(-1)) {
      case 'repositories': return Response.json({ total_count: 1, repositories: [repo] });
      case '20': return Response.json(repo);
      case '7': return Response.json({ id: observation.pullId, number: 7, title: observation.title,
        state: observation.pullState, head: { repo, ref: 'topic', sha: observation.headSha },
        base: { repo, ref: 'main', sha: observation.baseSha } });
      case 'check-suites': return Response.json({ total_count: 0, check_suites: [] });
      case 'check-runs': return Response.json({ total_count: 0, check_runs: [] });
      case 'statuses': return Response.json([]);
      default: throw new Error('Unexpected fixture App request');
    }
  }, Date.now, reviewRepo, undefined, true);
  const readReview = async (number, files, expected) => {
    assert.equal(number, 7);
    const override = await beforeObserve?.();
    const actual = app ? await appReader(number, files, expected) :
      { ...observation, observedAt: Date.now(), expiresAt: Date.now() + 5000 };
    return override ? { ...actual, ...override } : actual;
  };
  const start = async ({ correction, registered, ...options } = {}) => {
    const server = createServer(dataPath, {
      reviewHandler: createOverviewRequestHandler({ readReview }), reviewRepo,
      reviewIntake: createReviewIntake({ path, operatorKey, taskId, readReview, reviewRepo, correction, registered }), ...options,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const close = () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    t.after(() => server.listening ? close() : undefined);
    const call = async (route, body, extraHeaders = {}) => {
      const browser = { origin, 'sec-fetch-site': 'same-origin', 'x-hub-review': '1' };
      const auth = { authorization: `Bearer ${operatorKey}` };
      const response = await fetch(origin + '/local-review/api/intake' + (route === 'operator' ? '-operator' : ''), {
        method: 'POST', headers: { 'content-type': 'application/json', ...(route === 'operator' ? auth : browser), ...extraHeaders },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const cli = body => new Promise((resolve, reject) => {
      const script = fileURLToPath(new URL('../../scripts/review-intake.mjs', import.meta.url));
      const child = execFile(process.execPath, [script, 'operator', String(server.address().port)], {
        env: { HUB_REVIEW_INTAKE_OPERATOR_KEY: operatorKey },
      }, (error, stdout, stderr) => error ? reject(new Error(stderr || stdout)) : resolve(JSON.parse(stdout)));
      child.stdin.end(JSON.stringify(body));
    });
    return { call, cli, close, origin };
  };
  return { start, observation, temp, onObserve: callback => { beforeObserve = callback; },
    failApp: callback => { failApp = callback; } };
}

test('registered intake recovers a lost queue acknowledgement without claiming execution', async t => {
  const { start, observation } = await fixture(t);
  const queue = openHub(':memory:');
  t.after(() => queue.close());
  const fingerprint = Array(32).fill('AB').join(':');
  const runner = 'sample-runner';
  const repoId = 'sample-repo';
  const identity = { fingerprint, validFrom: 0, validTo: Date.now() + 60_000 };
  queue.join(identity, queue.invite(runner).token);
  queue.approve(runner, fingerprint);
  queue.approveGit(runner, fingerprint, repoId);
  let calls = 0;
  let released;
  let reads = 0;
  const correction = { repositoryId: '20', prepare: async () => ({ file: 'fixture.txt' }),
    verify: async () => assert.fail('an unbound local result must never acknowledge this dispatch') };
  const registered = { runner, fingerprint, repoId, expectedBytes: 1, expectedSha256: 'c'.repeat(64),
    releaseCorrection(workId, release) {
      released = structuredClone(release);
      const receipt = queue.releaseCorrection(workId, release);
      if (++calls === 1) throw new Error('fixture lost the receipt');
      return receipt;
    },
    readCorrectionOutcome(workId, release) {
      ++reads;
      assert.deepEqual(release, released);
      return queue.readCorrectionOutcome(workId, release);
    } };
  let server = await start({ correction, registered });
  const { scopeId } = (await server.call('browser', { ...scope, operation: 'inspect' })).body.scope;
  const key = { ...scope, scopeId };
  await server.call('browser', { ...key, operation: 'submit', feedback });
  const direct = await server.call('browser', { ...key, operation: 'direct' });
  const { attemptId } = direct.body.attempt;
  const dispatch = { ...key, attemptId, operation: 'start-correction' };
  assert.equal((await server.call('browser', dispatch)).status, 400);
  assert.equal(calls, 0);
  assert.equal((await server.call('operator', dispatch)).status, 503);
  const observe = { ...dispatch, operation: 'observe-correction' };
  const pending = await server.call('operator', observe);
  assert.equal(pending.body.attempt.status, 'dispatch-pending');
  assert.equal(pending.body.runnerState, undefined);
  assert.equal(reads, 0);
  assert.equal(pending.body.attempt.startedAt, undefined);
  assert.equal(queue.inspect().tasks.length, 1);
  assert.equal((await server.call('operator', { ...dispatch, operation: 'finish-correction' })).status, 409);
  await server.close();
  server = await start({ correction, registered });
  observation.headSha = 'd'.repeat(40);
  assert.equal((await server.call('operator', dispatch)).status, 409);
  assert.equal(calls, 1);
  observation.headSha = headSha;
  const accepted = await server.call('operator', dispatch);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.attempt.status, 'dispatched');
  assert.equal(accepted.body.attempt.startedAt, undefined);
  assert.deepEqual(accepted.body.attempt.dispatch, { status: 'accepted' });
  assert.deepEqual(await server.call('operator', dispatch), accepted);
  assert.equal(calls, 2);
  assert.equal(queue.inspect().tasks.length, 1);
  assert.equal((await server.call('browser', observe)).status, 400);
  assert.equal((await server.call('operator', { ...observe, attemptId: 'wrong-attempt' })).status, 409);
  assert.equal(reads, 0);
  assert.equal((await server.call('operator', observe)).body.runnerState, 'pending');
  const claimed = queue.claim(identity, undefined, undefined, CORRECTION_PROFILE);
  queue.start(identity, scopeId, claimed.attemptId, true);
  assert.equal((await server.call('operator', observe)).body.runnerState, 'running');
  const diffSha256 = 'f'.repeat(64);
  queue.result(identity, scopeId, claimed.attemptId, { status: 'verified', headSha,
    changedPaths: [released.file], fileBytes: released.expectedBytes,
    fileSha256: released.expectedSha256, diffSha256 }, true);
  const seen = (await server.call('operator', observe)).body;
  assert.equal(seen.runnerState, 'result-verified');
  assert.equal(seen.state, 'released');
  assert.deepEqual(seen.attempt, accepted.body.attempt);
  assert.ok(!JSON.stringify(seen).includes(diffSha256));
  queue.revoke(runner);
  assert.equal((await server.call('operator', observe)).body.runnerState, 'unavailable');
  assert.equal(reads, 4);
  assert.equal((await server.call('operator', { ...dispatch, operation: 'finish-correction' })).status, 409);
});

test('rough Japanese is stored verbatim on the exact scope and requires a resolved supplement or direct send', async t => {
  const { start, observation } = await fixture(t);
  let server = await start();
  const { scopeId } = (await server.call('browser', { ...scope, operation: 'inspect' })).body.scope;
  const stored = { ...scope, scopeId, operation: 'submit', feedback };
  assert.equal((await server.call('browser', { ...stored, headSha: 'd'.repeat(40) })).status, 409);
  assert.equal((await server.call('browser', { ...stored, scopeId: 'a'.repeat(64) })).status, 409);
  assert.equal((await server.call('browser', { ...stored, actor: { role: 'resident' } })).status, 400);
  assert.equal((await server.call('browser', stored, { origin: 'http://other.test' })).status, 403);
  const pending = await server.call('browser', stored);
  assert.equal(pending.status, 200);
  assert.equal(pending.body.original, feedback);
  assert.equal(pending.body.state, 'awaiting_intake');
  assert.equal(pending.body.attempt, null);
  assert.deepEqual(await server.call('browser', stored), pending);
  assert.equal((await server.call('browser', { ...stored, feedback: '上書き' })).status, 409);
  const handoff = { ...scope, scopeId, operation: 'supplement', supplement };
  assert.equal((await server.call('operator', handoff, { authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await server.call('operator', handoff, { origin: server.origin })).status, 403);
  assert.equal((await server.call('browser', handoff)).status, 400);
  assert.equal((await server.call('operator', { ...handoff, taskId: 'other-task' })).status, 404);
  assert.equal((await server.call('operator', { ...handoff, supplement: { ...supplement, source: null } })).status, 400);
  const unresolved = { ...supplement, unresolved: ['どの画面か確認が必要'] };
  assert.equal((await server.cli({ ...handoff, supplement: unresolved })).state, 'awaiting_intake');
  const run = { ...scope, scopeId, operation: 'run' };
  assert.equal((await server.call('operator', run)).status, 409);
  await server.close();
  server = await start();
  assert.deepEqual((await server.cli({ ...scope, operation: 'inspect' })).supplement, unresolved);
  observation.headSha = 'c'.repeat(40);
  assert.equal((await server.call('operator', handoff)).status, 409);
  observation.headSha = headSha;
  observation.pullId = 41;
  assert.equal((await server.call('operator', handoff)).status, 409);
  observation.pullId = 40;
  observation.pullState = 'closed';
  assert.equal((await server.call('operator', handoff)).status, 409);
  observation.pullState = 'open';
  const released = await server.cli(handoff);
  assert.equal(released.state, 'released');
  assert.deepEqual(released.supplement, supplement);
  assert.equal(released.attempt.taskId, taskId);
  assert.equal(released.attempt.release.mode, 'resident');
  assert.deepEqual(await server.cli(handoff), released);
  assert.equal((await server.call('operator', { ...handoff, supplement: { ...supplement, interpretation: '差し替え' } })).status, 409);
  const completed = await server.cli(run);
  assert.equal(completed.state, 'acknowledged');
  assert.equal(completed.attempt.attemptId, released.attempt.attemptId);
  assert.equal(completed.attempt.receipt.answer, 42);
  assert.match(completed.attempt.receipt.payloadSha256, /^[a-f0-9]{64}$/);
  await server.close();
  server = await start();
  assert.deepEqual(await server.cli(run), completed);
});

test('direct and mediated send compete for a single release across two servers on the same ledger', async t => {
  const { start, observation } = await fixture(t);
  const ui = await start();
  const worker = await start();
  for (const [first, sha] of [['browser', headSha], ['operator', 'c'.repeat(40)]]) {
    observation.headSha = sha;
    const exact = { ...scope, headSha: sha };
    const { scopeId } = (await ui.call('browser', { ...exact, operation: 'inspect' })).body.scope;
    await ui.call('browser', { ...exact, scopeId, operation: 'submit', feedback });
    const routes = {
      browser: () => ui.call('browser', { ...exact, scopeId, operation: 'direct' }),
      operator: () => worker.call('operator', { ...exact, scopeId, operation: 'supplement', supplement }),
    };
    const other = first === 'browser' ? 'operator' : 'browser';
    const [left, right] = await Promise.all([routes[first](), routes[other]()]);
    assert.deepEqual([left.status, right.status].sort(), [200, 409]);
    const winner = left.status === 200 ? first : other;
    const stored = await worker.cli({ ...exact, operation: 'inspect' });
    assert.equal(stored.attempt.release.mode, winner === 'operator' ? 'resident' : 'human_direct');
    assert.equal(stored.attempt.taskId, taskId);
    assert.equal((await routes[winner]()).body.attempt.attemptId, stored.attempt.attemptId);
    assert.equal((await worker.cli({ ...exact, scopeId, operation: 'run' })).attempt.receipt.answer, 42);
  }
});

test('Tailnet rejects intake endpoints and the read-only Hub server cannot mutate review state', async t => {
  const config = { listenIP: '100.64.10.20', listenPort: 4318, backendPort: 4317 };
  const host = `${config.listenIP}:${config.listenPort}`;
  const { start } = await fixture(t);
  const server = await start({ readOnlyData: { tasks: [] } });
  for (const route of ['intake', 'intake-operator']) {
    const url = '/local-review/api/' + route;
    const request = { url, rawHeaders: ['Host', host], headers: { host },
      socket: { localAddress: config.listenIP, remoteAddress: '100.64.10.21' } };
    assert.equal(viewRejection({ ...request, method: 'POST' }, config)[0], 403);
    assert.equal(viewRejection({ ...request, method: 'GET' }, config)[0], 404);
    assert.equal((await fetch(server.origin + url, { method: 'POST' })).status, 404);
  }
});

const gitExecutable = process.env.HUB_GIT_TEST_EXE;
const gitRequired = { skip: !gitExecutable && 'Set HUB_GIT_TEST_EXE to an absolute local Git executable' };
const originalText = 'This is teh verification text.\n';
const correctedText = 'This is the verification text.\n';
const hash = content => createHash('sha256').update(content).digest('hex');

async function correctionFixture(t, options) {
  const hub = await fixture(t, options);
  const cwd = await realpath(hub.temp);
  const checkout = join(cwd, 'checkout');
  const env = { SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '' };
  const git = (...args) => execFileSync(gitExecutable, args, { cwd, env, timeout: 5000, encoding: 'utf8' });
  git('init', '--quiet', '--template=', checkout);
  const path = join(checkout, 'verification.txt');
  await writeFile(path, originalText);
  await writeFile(join(checkout, 'README.md'), 'Unrelated tracked file\n');
  const inCheckout = (...args) => git('-C', checkout, ...args);
  inCheckout('config', 'core.autocrlf', 'false');
  inCheckout('add', 'verification.txt', 'README.md');
  inCheckout('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
  const head = inCheckout('rev-parse', 'HEAD').trim();
  hub.observation.headSha = head;
  const correction = createSupervisedCorrection({ checkout, executable: gitExecutable, repositoryId: '20',
    file: 'verification.txt', expectedSha256: hash(correctedText) });
  const start = () => hub.start({ correction });
  const server = await start();
  const exact = { ...scope, headSha: head };
  const inspect = (client = server) => client.call('operator', { ...exact, operation: 'inspect' });
  const { body: { scope: { scopeId } } } = await inspect();
  const command = { ...exact, scopeId };
  const call = (operation, fields = {}, client = server) => client.call('operator', { ...command, operation, ...fields });
  assert.equal((await server.call('browser', { ...command, operation: 'submit', feedback })).status, 200);
  const release = () => server.call('browser', { ...command, operation: 'direct' });
  return { ...hub, start, startPeer: () => hub.start(), server, checkout, path, head, git: inCheckout,
    call, release, inspect, command };
}

test('supervised release binds the attempt before start and survives replay by an unconfigured peer',
  gitRequired, async t => {
    const f = await correctionFixture(t);
    const peer = await f.startPeer();
    const released = await f.release();
    assert.equal(released.status, 200);
    const { attempt } = released.body;
    const run = await f.call('run', {}, peer);
    assert.deepEqual(run, { status: 409, body: { error: 'supervised-correction-required' } });
    assert.equal(attempt.profile, 'operator-text-correction-v1');
    assert.deepEqual(attempt.binding, { taskId, attemptId: attempt.attemptId, repositoryId: '20',
      prId: '40', number: 7, headSha: f.head });
    assert.deepEqual(await peer.call('browser', { ...f.command, operation: 'direct' }), released);
    assert.deepEqual((await f.inspect()).body.attempt, attempt);
  });

test('local correction reserves once across servers and records independently measured Git diff and file bytes',
  gitRequired, async t => {
    const f = await correctionFixture(t);
    const unresolved = { ...supplement, unresolved: ['Which text?'] };
    assert.equal((await f.call('supplement', { supplement: unresolved })).body.attempt, null);
    assert.equal((await f.release()).body.error, 'unresolved-input');
    assert.equal(await readFile(f.path, 'utf8'), originalText);
    const { body: { attempt: released } } = await f.call('supplement', { supplement });
    const { attemptId } = released;
    assert.equal((await f.call('run')).body.error, 'supervised-correction-required');
    assert.equal((await f.call('start-correction', { attemptId, command: 'echo' })).status, 400);
    assert.equal((await f.call('start-correction', { attemptId: 'stale' })).status, 409);
    const started = await f.call('start-correction', { attemptId });
    assert.equal(started.status, 202);
    const peer = await f.startPeer();
    assert.deepEqual(await f.call('run', {}, peer),
      { status: 409, body: { error: 'supervised-correction-required' } });
    assert.equal(released.profile, 'operator-text-correction-v1');
    assert.equal(started.body.attempt.profile, released.profile);
    assert.deepEqual(started.body.handoff.binding, released.binding);
    assert.deepEqual(started.body.attempt.binding, released.binding);
    assert.deepEqual((await f.inspect(peer)).body.attempt, started.body.attempt);
    assert.equal((await f.call('start-correction', { attemptId })).body.handoff, undefined);
    assert.equal((await f.call('finish-correction', { attemptId, tests: ['passed'] })).status, 400);
    assert.equal(await readFile(f.path, 'utf8'), originalText);
    await f.server.close();
    const restarted = await f.start();
    assert.equal((await f.call('observe-correction', { attemptId }, restarted)).body.attempt.status, 'running');
    await writeFile(f.path, correctedText);
    const second = await f.start();
    const finish = client => f.call('finish-correction', { attemptId }, client);
    const [left, right] = await Promise.all([finish(restarted), finish(second)]);
    assert.deepEqual(left, right);
    const { body: result } = left;
    const { receipt, claimReceipt } = result.attempt;
    assert.equal(result.state, 'acknowledged');
    assert.equal(result.attempt.status, 'completed');
    assert.equal(claimReceipt.requestId, attemptId);
    assert.equal(claimReceipt.status, 'claimed');
    assert.deepEqual(receipt.binding, { taskId, attemptId, repositoryId: '20', prId: '40', number: 7, headSha: f.head });
    assert.equal(receipt.preEditHeadSha, f.head);
    assert.deepEqual(receipt.binding, released.binding);
    assert.equal(await readFile(f.path, 'utf8'), correctedText);
    assert.equal(f.git('status', '--porcelain'), ' M verification.txt\n');
    assert.deepEqual(receipt.changedPaths, ['verification.txt']);
    assert.deepEqual(receipt.tests.map(check => check.status), Array(3).fill('passed'));
    assert.equal(receipt.fileSha256, hash(correctedText));
    const patch = f.git('diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', 'HEAD', '--', 'verification.txt');
    assert.equal(receipt.diffSha256, hash(patch));
    t.diagnostic(`verified diff ${receipt.changedPaths.join(', ')} sha256=${receipt.diffSha256}`);
    f.observation.headSha = 'd'.repeat(40);
    assert.deepEqual(await finish(restarted), left);
  });

test('explicit finish retries an unavailable App on the same attempt and only acknowledges once',
  gitRequired, async t => {
    const f = await correctionFixture(t, { app: true });
    const { body: { attempt: { attemptId } } } = await f.release();
    const started = await f.call('start-correction', { attemptId });
    assert.equal(started.status, 202);
    await writeFile(f.path, correctedText);

    f.failApp(() => 503);
    const finish = (client = f.server) => f.call('finish-correction', { attemptId }, client);
    const pending = await finish();
    assert.equal(pending.status, 200);
    assert.equal(pending.body.state, 'released');
    assert.equal(pending.body.attempt.status, 'pending-verification');
    assert.equal(pending.body.attempt.receipt, undefined);
    assert.equal(pending.body.attempt.attemptId, attemptId);
    const evidence = pending.body.attempt.unpromotedEvidence;
    assert.equal(evidence.fileSha256, hash(correctedText));
    f.failApp(() => 'timeout');
    assert.deepEqual(await finish(), pending);
    f.failApp(undefined);
    f.onObserve(() => ({ observedAt: Date.now() - 1000, expiresAt: Date.now() - 1 }));
    assert.deepEqual(await finish(), pending);
    f.onObserve(undefined);
    const peer = await f.startPeer();
    assert.equal((await f.call('run', {}, peer)).body.error, 'supervised-correction-required');
    assert.deepEqual(await f.call('start-correction', { attemptId }),
      { status: 409, body: { error: 'correction-reconciliation-required' } });
    let reads = 0;
    f.onObserve(() => { reads++; });
    assert.deepEqual((await f.call('observe-correction', { attemptId })).body, pending.body);
    assert.equal(reads, 0);

    const second = await f.start();
    const completed = await finish(second);
    assert.equal(completed.body.state, 'acknowledged');
    const { receipt, ...attempt } = completed.body.attempt;
    assert.equal(attempt.status, 'completed');
    assert.equal(attempt.attemptId, attemptId);
    assert.equal(attempt.startedAt, started.body.attempt.startedAt);
    assert.deepEqual(attempt.claimReceipt, started.body.attempt.claimReceipt);
    const { completedAt, acknowledgement, ...output } = receipt;
    assert.ok(completedAt && acknowledgement);
    assert.deepEqual(output, evidence);
    assert.deepEqual(await finish(), completed);
    assert.equal(reads, 1);
  });

for (const variant of ['moved PR', 'closed PR', 'different PR ID', 'moved base', 'permission', 'invalid App evidence',
  'changed checkout', 'edit during lookup']) {
  test(`pending correction becomes permanently non-promotable after ${variant}`, gitRequired, async t => {
    const f = await correctionFixture(t, { app: true });
    const { body: { attempt: { attemptId } } } = await f.release();
    assert.equal((await f.call('start-correction', { attemptId })).status, 202);
    await writeFile(f.path, correctedText);
    const finish = () => f.call('finish-correction', { attemptId });
    f.failApp(() => 503);
    assert.equal((await finish()).body.attempt.status, 'pending-verification');
    const original = { ...f.observation };
    f.failApp(path => path.endsWith('/check-suites') ? 503 : undefined);
    if (variant === 'moved PR') f.observation.headSha = 'd'.repeat(40);
    if (variant === 'closed PR') f.observation.pullState = 'closed';
    if (variant === 'different PR ID') f.observation.pullId++;
    if (variant === 'moved base') f.observation.baseSha = 'e'.repeat(40);
    if (variant === 'permission') f.failApp(() => 403);
    if (variant === 'invalid App evidence') f.observation.baseSha = 'invalid';
    if (variant === 'changed checkout') await writeFile(f.path, 'Different bytes\n');
    if (variant === 'edit during lookup') {
      f.failApp(undefined);
      f.onObserve(async () => { await writeFile(f.path, 'Different bytes\n'); });
    }
    const historical = await finish();
    assert.equal(historical.body.attempt.status, 'needs-reconciliation');
    assert.equal(historical.body.attempt.receipt, undefined);
    Object.assign(f.observation, original);
    f.failApp(undefined);
    f.onObserve(undefined);
    await writeFile(f.path, correctedText);
    assert.deepEqual(await finish(), historical);
  });
}

for (const variant of ['wrong HEAD', 'dirty checkout', 'hardlinked file', 'stale PR at start']) {
  test(`local correction with ${variant} cannot promote evidence`, gitRequired, async t => {
    const f = await correctionFixture(t);
    const { body: { attempt: { attemptId } } } = await f.release();
    if (variant === 'wrong HEAD') {
      f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'new');
    }
    if (variant === 'dirty checkout') await writeFile(join(f.checkout, 'other.txt'), 'untracked');
    if (variant === 'hardlinked file') await link(f.path, join(f.temp, 'linked.txt'));
    let observations = 0;
    f.onObserve(() => {
      observations++;
      if (variant === 'stale PR at start' && observations === 2) {
        f.observation.pullId = 41;
        f.onObserve(() => { f.observation.pullId = 40; });
      }
    });
    const started = await f.call('start-correction', { attemptId });
    assert.deepEqual(started, { status: 409,
      body: { error: variant === 'stale PR at start' ? 'stale-review' : 'checkout-preflight' } });
    assert.equal((await f.inspect()).body.attempt.status, 'assigned');
    assert.equal(await readFile(f.path, 'utf8'), originalText);
  });
}

for (const variant of ['moved PR', 'extra file', 'wrong bytes', 'staged file', 'changed checkout config']) {
  test(`local correction preserves the attempt and withholds promotion after ${variant}`, gitRequired, async t => {
    const f = await correctionFixture(t);
    const { body: { attempt: { attemptId } } } = await f.release();
    const second = await f.start();
    const start = client => f.call('start-correction', { attemptId }, client);
    const responses = await Promise.all([start(f.server), start(second)]);
    assert.deepEqual(responses.map(value => value.status).sort(), [202, 409]);
    const { body: { handoff } } = responses.find(value => value.status === 202);
    assert.equal(handoff.original, feedback);
    assert.equal(handoff.file, 'verification.txt');
    assert.equal(handoff.binding.headSha, f.head);
    await writeFile(f.path, variant === 'wrong bytes' ? 'Wrong\n' : correctedText);
    if (variant === 'moved PR') f.observation.headSha = 'd'.repeat(40);
    if (variant === 'extra file') await writeFile(join(f.checkout, 'README.md'), 'Unexpected change\n');
    if (variant === 'staged file') f.git('add', 'verification.txt');
    if (variant === 'changed checkout config') f.git('config', 'core.autocrlf', 'true');
    const { body: result } = await f.call('finish-correction', { attemptId });
    assert.equal(result.attempt.status, 'needs-reconciliation');
    assert.equal(result.attempt.receipt, undefined);
    assert.equal(result.state, 'released');
    assert.equal(Boolean(result.attempt.unpromotedEvidence), variant === 'moved PR');
    assert.deepEqual((await f.call('observe-correction', { attemptId })).body, result);
    if (variant === 'moved PR') {
      assert.deepEqual(result.attempt.unpromotedEvidence.binding, result.attempt.binding);
      f.observation.headSha = f.head;
      assert.deepEqual((await f.call('finish-correction', { attemptId })).body, result);
    }
    assert.equal((await f.call('abandon-correction', { attemptId })).body.attempt.status, 'abandoned');
    assert.equal((await f.call('finish-correction', { attemptId })).body.attempt.status, 'abandoned');
  });
}

test('headless localhost overview opens the real review and saves, reloads, and directly sends', {
  skip: !process.env.HUB_INTAKE_TEST_BROWSER,
}, async t => {
  const { start, temp } = await fixture(t);
  const server = await start();
  const errors = [];
  const page = await launchBrowser(process.env.HUB_INTAKE_TEST_BROWSER, temp, errors);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.send('Page.navigate', { url: server.origin + '/project/?view=overview&mode=task&task=' + taskId });
    await page.waitFor(() => document.querySelector('#task-local-review')?.hidden === false);
    await page.click('#task-local-review');
    await page.waitFor(() => document.querySelector('#github-review-intake')?.hidden === false);
    assert.equal(await page.evaluate(() => document.querySelector('#github-review-head').title), headSha);
    await page.fill('#github-review-intake-text', feedback);
    await page.click('#github-review-intake-form button');
    await page.waitFor(() => document.querySelector('#github-review-intake-status').textContent.includes('文脈確認待ち'));
    assert.equal((await server.cli({ ...scope, operation: 'inspect' })).attempt, null);
    const openedAt = await page.evaluate(() => performance.timeOrigin);
    await page.send('Page.reload');
    await page.waitFor(previous => performance.timeOrigin > previous &&
      document.querySelector('#github-review-intake-status')?.textContent.includes('文脈確認待ち'), openedAt);
    assert.equal(await page.evaluate(() => document.querySelector('#github-review-intake-original').textContent), feedback);
    await page.click('#github-review-intake-fallback summary');
    await page.click('#github-review-intake-direct');
    await page.waitFor(() => document.querySelector('#github-review-intake-status').textContent.includes('試行の実行待ち'));
    const { scope: { scopeId } } = await server.cli({ ...scope, operation: 'inspect' });
    assert.equal((await server.cli({ ...scope, scopeId, operation: 'run' })).attempt.receipt.answer, 42);
    await page.click('#github-review-intake-refresh');
    await page.waitFor(() => document.querySelector('#github-review-intake-status').textContent.includes('試験実行完了'));
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});
