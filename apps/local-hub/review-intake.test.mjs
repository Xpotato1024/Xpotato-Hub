import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createOverviewRequestHandler } from '../../project-overview/server.mjs';
import { launchBrowser } from '../../scripts/readability-browser.mjs';
import { initReviewIntake, createReviewIntake } from './review-intake.mjs';
import { createServer } from './server.mjs';
import { viewRejection } from './tailnet-view.mjs';

const taskId = 'review-task';
const reviewRepo = 'Xpotato1024/hub-github-fixture';
const operatorKey = 'f'.repeat(64);
const baseSha = 'b'.repeat(40);
const headSha = 'a'.repeat(40);
const scope = { taskId, baseSha, headSha };
const feedback = '  スマホでここが見づらい\n';
const sourceGit = process.env.HUB_INTAKE_TEST_GIT ??
  (process.platform === 'linux' && existsSync('/usr/bin/git') ? '/usr/bin/git' : undefined);
const supplement = {
  source: { kind: 'human-clarification', reference: 'レビュー会話 1', evidence: '幅 390px で保存ボタンが画面外' },
  interpretation: '修正メモ欄の保存ボタンの配置を確認する', unresolved: [],
};

async function fixture(t) {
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
  const readReview = number => {
    assert.equal(number, 7);
    return { ...observation, observedAt: Date.now(), expiresAt: Date.now() + 5000 };
  };
  const start = async ({ sourceCorrection, ...options } = {}) => {
    const server = createServer(dataPath, {
      reviewHandler: createOverviewRequestHandler({ readReview }), reviewRepo,
      reviewIntake: createReviewIntake({ path, operatorKey, taskId, readReview, reviewRepo, sourceCorrection }), ...options,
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
  return { start, observation, temp };
}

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

test('source pilot runs one exact local edit after release and replays the saved artifact after restart', {
  skip: !sourceGit,
}, async t => {
  const { start, temp, observation } = await fixture(t);
  const scratch = await realpath(await mkdtemp(join(temp, 'source-')));
  const sourceCorrection = { scratch, gitExecutable: sourceGit };
  let server = await start({ sourceCorrection });
  const { scopeId } = (await server.call('browser', { ...scope, operation: 'inspect' })).body.scope;
  const command = { ...scope, scopeId };
  const run = { ...command, operation: 'run' };
  const instruction = 'README.md の Integration marker を pending から verified に変更する';
  const original = '  README の marker、確認済みにして\n';
  assert.equal((await server.call('operator', run)).status, 409);
  assert.equal((await server.call('browser', { ...command, operation: 'submit', feedback: original })).body.original, original);
  const handoff = { ...command, operation: 'supplement', supplement: {
    source: { kind: 'human-clarification', reference: '合成フィクスチャの README.md', evidence: 'Integration marker: pending が 1 行ある' },
    interpretation: instruction, unresolved: [],
  } };
  const waiting = { ...handoff, supplement: { ...handoff.supplement, unresolved: ['対象の行を確認中'] } };
  assert.equal((await server.cli(waiting)).attempt, null);
  assert.equal((await server.call('operator', run)).status, 409);
  assert.deepEqual(await readdir(scratch), []);
  const released = await server.cli(handoff);
  assert.equal(released.attempt.status, 'assigned');
  assert.deepEqual(await readdir(scratch), []);
  assert.equal((await server.call('browser', run)).status, 400);
  assert.equal((await server.call('operator', { ...run, files: ['README.md', 'server.mjs'] })).status, 400);
  observation.headSha = 'e'.repeat(40);
  assert.equal((await server.call('operator', run)).status, 409);
  observation.headSha = headSha;
  const moved = scratch + '-offline';
  await rename(scratch, moved);
  try {
    assert.equal((await server.call('operator', run)).status, 503);
    assert.deepEqual((await server.cli({ ...scope, operation: 'inspect' })).attempt, released.attempt);
  } finally {
    await rename(moved, scratch);
  }
  await server.close();
  server = await start();
  assert.equal((await server.call('operator', run)).status, 503);
  await server.close();
  server = await start({ sourceCorrection });
  const [completed, duplicate] = await Promise.all([server.cli(run), server.cli(run)]);
  assert.deepEqual(duplicate, completed);
  assert.equal(completed.state, 'acknowledged');
  assert.equal(completed.original, original);
  assert.equal(completed.attempt.taskId, released.attempt.taskId);
  assert.equal(completed.attempt.attemptId, released.attempt.attemptId);
  const { receipt } = completed.attempt;
  const sample = new URL('../review-acceptance-fixture/source-correction-receipt.json', import.meta.url);
  assert.deepEqual(completed, JSON.parse(await readFile(sample, 'utf8')));
  assert.equal(receipt.profile, 'fixture-source-v1');
  assert.equal(receipt.checkout.expectedSha, receipt.checkout.headSha);
  assert.equal(receipt.checkout.headSha, '630a58cb7ff28b05c1a6eabd20ac0aa110ebca4f');
  assert.notEqual(receipt.checkout.headSha, headSha);
  assert.deepEqual(receipt.validation.changedPaths, ['README.md']);
  assert.equal(receipt.validation.status, 'passed');
  assert.equal(receipt.artifact.text, '# Hub correction fixture\n\nIntegration marker: verified\n');
  assert.match(receipt.artifact.diff, /-Integration marker: pending\n\+Integration marker: verified\n/);
  for (const [value, hash] of [[receipt.artifact.text, receipt.artifact.sha256],
    [receipt.artifact.diff, receipt.artifact.diffSha256]]) {
    assert.equal(hash, createHash('sha256').update(value).digest('hex'));
  }
  assert.deepEqual(await readdir(scratch), []);
  await server.close();
  server = await start({ sourceCorrection });
  assert.deepEqual(await server.cli(run), completed);
  assert.deepEqual(await readdir(scratch), []);

  observation.headSha = 'c'.repeat(40);
  const next = { ...scope, headSha: observation.headSha };
  const newScope = (await server.cli({ ...next, operation: 'inspect' })).scope.scopeId;
  const direct = { ...next, scopeId: newScope };
  await server.call('browser', { ...direct, operation: 'submit', feedback });
  assert.deepEqual(await server.call('browser', { ...direct, operation: 'direct' }), {
    status: 409, body: { error: 'fixture-edit-outside-scope' },
  });
  assert.equal((await server.cli({ ...next, operation: 'inspect' })).attempt, null);
  assert.deepEqual(await readdir(scratch), []);

  observation.headSha = 'd'.repeat(40);
  const directScope = { ...scope, headSha: observation.headSha };
  const directId = (await server.cli({ ...directScope, operation: 'inspect' })).scope.scopeId;
  const directCommand = { ...directScope, scopeId: directId };
  await server.call('browser', { ...directCommand, operation: 'submit', feedback: instruction });
  assert.equal((await server.call('browser', { ...directCommand, operation: 'direct' })).body.state, 'released');
  const directResult = await server.cli({ ...directCommand, operation: 'run' });
  assert.equal(directResult.attempt.receipt.artifact.diffSha256, receipt.artifact.diffSha256);
  assert.deepEqual(await readdir(scratch), []);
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
