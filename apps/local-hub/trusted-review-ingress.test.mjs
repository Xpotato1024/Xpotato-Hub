import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { realpath, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { openHub } from '../local-runner/storage.mjs';
import { CORRECTION_PROFILE } from '../local-runner/git-contract.mjs';
import { runOnce } from '../local-runner/runner.mjs';
import { createSupervisedCorrection } from './supervised-correction.mjs';
import { startLocalHubRuntime } from './local-runtime.mjs';
import { createRegisteredReviewAdapter } from './registered-review-lifecycle.mjs';
import { createCanonicalIntakeDispatchReader, initReviewIntake } from './review-intake.mjs';
import { writeData } from './storage/store.mjs';
import { createTrustedReviewIngress } from './trusted-review-ingress.mjs';
import { createServer } from './server.mjs';

const route = '/local-review/api/intake-operator';

test('an arbitrary third argument cannot receive the task reader', async () => {
  let invoked = false;
  const [handle] = createServer('unused', {}, () => { invoked = true; }).listeners('request');
  let status;
  await handle({ method: 'POST', url: route, headers: { host: 'localhost:1234' },
    socket: { localPort: 1234, remoteAddress: '127.0.0.1' } }, {
    setHeader() {}, writeHead(code) { status = code; }, end() {},
  });
  assert.equal(status, 405);
  assert.equal(invoked, false);
});

test('trusted review startup fails closed without an authorizer or a genuine held adapter', async () => {
  assert.equal(await createTrustedReviewIngress(), undefined);
  const intakeOptions = { reviewRepo: 'fixture-owner/review', correction: { prepare() {} } };
  await assert.rejects(createTrustedReviewIngress({ intakeOptions }), /Invalid trusted review options/u);
  await assert.rejects(createTrustedReviewIngress({
    intakeOptions, authorize: () => true, getRegisteredReviewAdapter: () => Object.freeze({ isReady: () => true }),
  }), /ready held registered adapter/u);
});

async function exerciseTrustedReview(executable, loseResultAck = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hub-trusted-review-')));
  let runtime;
  let queue;
  try {
    if (executable) assert.ok(isAbsolute(executable));
    const checkout = join(root, 'checkout');
    const file = 'fixture.txt';
    const beforeText = 'before\n';
    const afterText = '修正後\n';
    const expectedSha256 = createHash('sha256').update(Buffer.from(afterText, 'utf8')).digest('hex');
    let headSha = 'a'.repeat(40);
    let correction = { repositoryId: '20', prepare: () => ({ file }) };
    if (executable) {
      const env = { SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR,
        TEMP: process.env.TEMP, TMP: process.env.TMP, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' };
      const git = (...args) => execFileSync(executable, args, { cwd: root, env, timeout: 5000, encoding: 'utf8' });
      git('init', '--quiet', '--template=', checkout);
      await writeFile(join(checkout, file), beforeText, 'utf8');
      git('-C', checkout, 'config', 'core.autocrlf', 'false');
      git('-C', checkout, 'add', '--', file);
      git('-C', checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgsign=false', '-c', 'maintenance.auto=false', 'commit', '-m', 'fixture');
      headSha = git('-C', checkout, 'rev-parse', 'HEAD').trim();
      correction = createSupervisedCorrection({ checkout, executable, repositoryId: '20', file, expectedSha256 });
    }
    const path = join(root, 'intake.sqlite');
    const queuePath = join(root, 'queue.sqlite');
    const dataPath = join(root, 'tasks.json');
    const clock = () => 2000;
    const taskId = 'fixture-review';
    const reviewRepo = 'fixture-owner/review';
    const operatorKey = 'f'.repeat(64);
    const stamp = '2026-01-01T00:00:00.000Z';
    const task = {
      id: taskId, project: 'Fixture', title: 'Review', status: '未確認', nextAction: 'Review',
      owner: 'Fixture owner', deadline: null, updatedAt: stamp, verifiedAt: null,
      sourceUrl: `https://github.com/${reviewRepo}/pull/7`,
      progressThread: null, progressRef: null, notes: '', completionNote: '',
    };
    const ledger = {
      schemaVersion: 1, revision: 1, seededAt: stamp, updatedAt: stamp, sourceNote: 'Fixture',
      sourceThread: null, tasks: [task], history: [],
    };
    await writeData(dataPath, ledger);
    initReviewIntake(path);
    const input = { taskId, baseSha: 'b'.repeat(40), headSha };
    let onReadReview = () => {};
    const intakeOptions = {
      path, taskId, operatorKey, reviewRepo, clock,
      correction,
      readReview: async () => (await onReadReview(), {
        status: 'no-checks', repository: reviewRepo, number: 7, pullState: 'open',
        repositoryId: 20, installationId: 10, ownerId: 30, pullId: 40,
        baseSha: input.baseSha, headSha: input.headSha, observedAt: 1000, expiresAt: 5000,
      }),
    };
    const origin = 'http://localhost';
    const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const projectId = `project:${digest(task.project)}`;
    const scopeId = digest([projectId, taskId, reviewRepo, 20, 10, 30, 40, 7, input.baseSha, input.headSha]);
    const attemptId = `correction:${scopeId}`;
    const runner = 'fixture-runner';
    const fingerprint = Array(32).fill('AB').join(':');
    const repoId = 'fixture-repo';
    queue = openHub(queuePath, clock, { resolveExpiredUnissuedApproval: createCanonicalIntakeDispatchReader(path) });
    queue.join({ fingerprint, validFrom: 0, validTo: 6000 }, queue.invite(runner).token);
    queue.approve(runner, fingerprint);
    queue.approveGit(runner, fingerprint, repoId);
    const adapter = createRegisteredReviewAdapter({
      workId: scopeId, validFrom: 1000, validTo: 4000,
      scope: {
        runner, fingerprint, repoId, taskId, attemptId, headSha: input.headSha, number: 7,
        repositoryId: '20', prId: '40', file, expectedBytes: Buffer.byteLength(afterText), expectedSha256,
      },
    }, queue);
    const calls = [];
    let authorize = () => false;
    let verifyHumanFeedback;
    const trustedReview = {
      intakeOptions, getRegisteredReviewAdapter: () => adapter,
      verifyHumanFeedback: (...args) => verifyHumanFeedback?.(...args),
      authorize(action, context) { calls.push(action); return authorize(action, context); },
    };
    const args = { dataPath, port: 0 };
    const call = async ({ endpoint = route, headers = {}, operation = 'start-correction', body = {} } = {}) => {
      const res = await fetch(`http://127.0.0.1:${runtime.viewer.address().port}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${operatorKey}`, ...headers },
        body: JSON.stringify({ ...input, operation, ...(operation === 'inspect' ? {} : { scopeId }),
          ...(['inspect', 'supplement', 'submit'].includes(operation) ? {} : { attemptId }), ...body }),
      });
      return { status: res.status, body: await res.json() };
    };
    await assert.rejects(startLocalHubRuntime({ ...args, trustedReview: {
      ...trustedReview, getRegisteredReviewAdapter: () => Object.freeze({ ...adapter }),
    } }), /ready held registered adapter/u);
    runtime = await startLocalHubRuntime(args);
    assert.equal((await call()).status, 405);
    await runtime.close();
    runtime = await startLocalHubRuntime({ ...args, viewerOptions: { trustedReview } });
    assert.equal((await call()).status, 405);
    await runtime.close();
    runtime = await startLocalHubRuntime({ ...args, trustedReview, viewerOptions: { visibleProjectIds: [] } });
    assert.equal((await call()).status, 404);
    await runtime.close();
    runtime = await startLocalHubRuntime({ ...args, trustedReview });
    assert.equal((await call({ endpoint: route + '?x=1' })).status, 405);
    assert.equal((await call({ endpoint: '/local-review/api/intake' })).status, 405);
    assert.equal((await call({ headers: { authorization: 'Bearer invalid' } })).status, 403);
    assert.equal((await call({ headers: { origin } })).status, 403);
    assert.equal((await call({ headers: { 'sec-fetch-site': 'same-origin' } })).status, 403);
    assert.equal(calls.length, 0);
    authorize = () => true;
    const inspected = await call({ operation: 'inspect' });
    assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
    assert.equal(inspected.body.scope.scopeId, scopeId);
    const submission = { operation: 'submit', body: { feedback: 'Fixture feedback' } };
    assert.equal((await call(submission)).status, 403);
    const headers = { 'x-human-feedback-person': 'person-1', 'x-human-feedback-proof': 'fixture-proof' };
    const signedOffer = { ...inspected.body.scope, feedbackDigest: digest('Fixture feedback'),
      personId: 'person-1', proof: 'fixture-proof' };
    const matching = offer => {
      assert.deepEqual(offer, signedOffer);
      const { feedbackDigest, personId, proof: _proof, ...scope } = offer;
      return { scope, feedbackDigest, sourceId: 'source-1', personId, kind: 'human', observedAt: 1000, expiresAt: 4000 };
    };
    verifyHumanFeedback = matching;
    assert.equal((await call({ ...submission, headers: { ...headers, 'x-human-feedback-proof': 'wrong-proof' } })).status, 403);
    verifyHumanFeedback = offer => ({ ...matching(offer), personId: 'another-person' });
    assert.equal((await call({ ...submission, headers })).status, 403);
    verifyHumanFeedback = offer => ({ ...matching(offer), expiresAt: 2000 });
    assert.equal((await call({ ...submission, headers })).status, 403);
    verifyHumanFeedback = offer => ({ ...matching(offer), feedbackDigest: '0'.repeat(64) });
    assert.equal((await call({ ...submission, headers })).status, 403);
    verifyHumanFeedback = offer => ({ ...matching(offer), scope: { ...inspected.body.scope, ownerId: '99' } });
    assert.equal((await call({ ...submission, headers })).status, 403);
    for (const invalid of [offer => ({ ...matching(offer), kind: 'service' }), () => true]) {
      verifyHumanFeedback = invalid;
      assert.equal((await call({ ...submission, headers })).status, 403);
    }
    for (const personId of ['local-owner', 'local-context-operator', 'local-correction-fixture', 'pr-submission']) {
      verifyHumanFeedback = () => assert.fail('reserved person reached verifier');
      const rejected = await call({ ...submission, headers: { ...headers, 'x-human-feedback-person': personId } });
      assert.equal(rejected.status, 403);
      assert.equal(JSON.stringify(rejected.body).includes('fixture-proof'), false);
    }
    const assertNoSubmission = () => {
      const db = new DatabaseSync(path, { readOnly: true });
      try { assert.equal(db.prepare('SELECT count(*) AS count FROM intake').get().count, 0); } finally { db.close(); }
      assert.equal(queue.inspect().tasks.length, 0);
    };
    assertNoSubmission();
    const changedTask = () => writeData(dataPath, { ...ledger, revision: 2, tasks: [{ ...task, owner: 'Changed owner' }] });
    verifyHumanFeedback = async offer => { const attestation = matching(offer); await changedTask(); return attestation; };
    assert.equal((await call({ ...submission, headers })).status, 409);
    assertNoSubmission();
    await writeData(dataPath, ledger);
    verifyHumanFeedback = offer => {
      const attestation = matching(offer);
      onReadReview = changedTask;
      return attestation;
    };
    assert.equal((await call({ ...submission, headers })).status, 409);
    onReadReview = () => {};
    assertNoSubmission();
    await writeData(dataPath, ledger);
    authorize = (action, context) => {
      assert.equal(context.headers['x-human-feedback-person'], undefined);
      assert.equal(context.headers['x-human-feedback-proof'], undefined);
      assert.equal(context.headers.authorization, undefined);
      return action.feedbackDigest === signedOffer.feedbackDigest;
    };
    assert.equal((await call({ ...submission, headers, body: { feedback: 'mutated feedback' } })).status, 403);
    verifyHumanFeedback = (offer, context) => {
      assert.equal(context.headers['x-human-feedback-proof'], undefined);
      const attestation = matching(offer);
      onReadReview = () => {
        attestation.personId = 'person-2';
        attestation.scope.headSha = '0'.repeat(40);
      };
      return attestation;
    };
    const submitted = await call({ ...submission, headers });
    onReadReview = () => {};
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.equal(submitted.body.original, 'Fixture feedback');
    assert.equal(submitted.body.attempt, null);
    const submittedDb = new DatabaseSync(path, { readOnly: true });
    try {
      const { entry } = submittedDb.prepare('SELECT entry FROM intake WHERE id = ?').get(scopeId);
      assert.equal(JSON.parse(entry).commands[0].actorId, 'person-1');
      assert.equal(entry.includes('fixture-proof'), false);
    } finally { submittedDb.close(); }
    assert.equal(queue.inspect().tasks.length, 0);
    calls.length = 0;
    // This is the resident's addendum; the original attestation does not prove it.
    const supplement = { source: { kind: 'human-clarification', reference: 'fixture reference', evidence: 'fixture evidence' },
      interpretation: 'fixture interpretation', unresolved: [] };
    authorize = () => true;
    const held = await call({ operation: 'supplement', body: { supplement: { ...supplement, unresolved: ['Needs clarification'] } } });
    assert.equal(held.status, 200);
    assert.equal(held.body.attempt, null);
    assert.equal((await call()).status, 409);
    assert.equal(queue.inspect().tasks.length, 0);
    const supplementDigest = createHash('sha256').update(JSON.stringify(supplement)).digest('hex');
    const approved = { operation: 'supplement', task: { id: taskId, project: task.project, owner: task.owner, sourceUrl: task.sourceUrl },
      baseSha: input.baseSha, headSha: input.headSha, scopeId, attemptId: undefined, supplementDigest };
    authorize = (action, context) => context.method === 'POST' && context.url === route &&
      context.headers['x-fixture-assertion'] === 'verified' && isDeepStrictEqual(action, approved);
    const before = new DatabaseSync(path, { readOnly: true });
    const prior = before.prepare('SELECT entry, supplement, attempt FROM intake WHERE id = ?').get(scopeId);
    before.close();
    assert.equal((await call({ operation: 'supplement', headers: { 'x-fixture-assertion': 'verified' },
      body: { supplement: { ...supplement, interpretation: 'changed' } } })).status, 403);
    const after = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(after.prepare('SELECT entry, supplement, attempt FROM intake WHERE id = ?').get(scopeId), prior);
    after.close();
    const reordered = { unresolved: [], interpretation: supplement.interpretation,
      source: { evidence: supplement.source.evidence, reference: supplement.source.reference, kind: supplement.source.kind } };
    const accepted = await call({ operation: 'supplement', headers: { 'x-fixture-assertion': 'verified' },
      body: { supplement: reordered } });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.state, 'released');
    assert.equal(accepted.body.attempt.attemptId, attemptId);
    assert.deepEqual(accepted.body.supplement, supplement);
    assert.deepEqual(calls.at(-1), approved);
    calls.length = 0;
    authorize = (_action, context) => context.headers['x-fixture-assertion'] === 'verified';
    assert.equal((await call()).status, 403);
    assert.equal((await call({ headers: { 'x-fixture-assertion': 'invalid' } })).status, 403);
    assert.equal(queue.inspect().tasks.length, 0);
    authorize = () => { throw new Error('fixture failure'); };
    assert.equal((await call()).status, 403);
    authorize = async () => {
      await writeData(dataPath, { ...ledger, revision: 2, tasks: [{ ...task, owner: 'Changed owner' }] });
      return true;
    };
    assert.equal((await call()).status, 409);
    assert.equal(queue.inspect().tasks.length, 0);
    await writeData(dataPath, { ...ledger, revision: 3 });
    authorize = (_action, context) => {
      assert.equal(context.headers.authorization, undefined);
      return context.method === 'POST' && context.url === route && context.headers['x-fixture-assertion'] === 'verified';
    };
    const ack = await call({ headers: { 'x-fixture-assertion': 'verified' } });
    assert.equal(ack.status, 202, JSON.stringify(ack.body));
    assert.deepEqual(ack.body.attempt.dispatch, { status: 'accepted' });
    assert.deepEqual(calls.at(-1), {
      operation: 'start-correction', task: { id: taskId, project: task.project, owner: task.owner, sourceUrl: task.sourceUrl },
      baseSha: input.baseSha, headSha: input.headSha, scopeId, attemptId,
    });
    assert.equal(calls.length, 5);
    assert.deepEqual(await call({ headers: { 'x-fixture-assertion': 'verified' } }), ack);
    assert.equal(calls.length, 6);
    assert.equal(queue.inspect().tasks.length, 1);
    const db = new DatabaseSync(path, { readOnly: true });
    let release;
    try {
      const { attempt } = db.prepare('SELECT attempt FROM intake WHERE id = ?').get(scopeId);
      const durable = JSON.parse(attempt);
      assert.deepEqual(durable.dispatch.receipt, { workId: scopeId, runner });
      assert.equal(durable.attemptId, attemptId);
      release = Object.freeze(durable.dispatch.release);
    } finally { db.close(); }
    if (!executable) {
      queue.close();
      queue = undefined;
      assert.equal((await call()).status, 503);
      return;
    }
    const identity = { fingerprint, validFrom: 0, validTo: 6000 };
    const approval = Object.freeze({ taskId, attemptId, repositoryId: '20', prId: '40', number: 7,
      headSha, repository: reviewRepo, ownerId: '30', installationId: '10', baseSha: input.baseSha });
    const observation = Object.freeze({ status: 'observed', pullState: 'open', repository: reviewRepo, number: 7,
      repositoryId: 20, pullId: 40, ownerId: 30, installationId: 10, headSha, baseSha: input.baseSha,
      observedAt: 1000, expiresAt: 5000 });
    let executions = 0;
    const heldCorrection = Object.freeze({ workId: scopeId, approval, release, before: beforeText, after: afterText,
      observe: () => observation,
      async withVerifiedWorkspace(binding, callback) {
        assert.deepEqual(binding, release);
        await callback(Object.freeze({ release, prepare: correction.prepare, finish: correction.verify }));
      },
      async invokeHeldCodex(descriptor) {
        assert.deepEqual(JSON.parse(descriptor.input.split('\n')[1]), { file, before: beforeText, after: afterText });
        assert.equal(await readFile(join(checkout, file), 'utf8'), beforeText);
        executions++;
        await writeFile(join(checkout, file), afterText, 'utf8');
        return { status: 'completed', counts: { fileChangeCompleted: 1, failed: 0, unknown: 0, shell: 0, otherTool: 0 } };
      },
    });
    let saved;
    const outbox = { pending: () => saved ? [saved] : [], hasStart: () => false, reserveStart: () => true,
      save: envelope => { saved = envelope; }, ack: () => { saved = undefined; } };
    let nativeAttempt;
    let lostEnvelope;
    const actions = [];
    const request = async (action, body) => {
      actions.push(action);
      if (action === 'claim') {
        assert.deepEqual(body, { correctionProfile: CORRECTION_PROFILE });
        const claimed = queue.claim(identity, undefined, undefined, CORRECTION_PROFILE);
        if (claimed) { assert.equal(claimed.workId, scopeId); nativeAttempt = claimed.attemptId; }
        return claimed;
      }
      assert.equal(body.workId, scopeId);
      assert.equal(body.attemptId, nativeAttempt);
      if (action === 'start') return queue.start(identity, body.workId, body.attemptId, true);
      assert.equal(action, 'result');
      const receipt = queue.result(identity, body.workId, body.attemptId, body.result, true);
      if (loseResultAck && !lostEnvelope) {
        lostEnvelope = structuredClone(body);
        throw new Error('lost result acknowledgement');
      }
      if (loseResultAck) assert.deepEqual(body, lostEnvelope);
      return receipt;
    };
    const run = () => runOnce(request, outbox, () => assert.fail('generic launch'), { heldCorrection, clock });
    if (loseResultAck) {
      await assert.rejects(run(), /lost result acknowledgement/u);
      assert.deepEqual(outbox.pending(), [lostEnvelope]);
      assert.equal(lostEnvelope.result.status, 'verified');
      assert.equal(lostEnvelope.result.fileSha256, expectedSha256);
    } else {
      const outcome = await run();
      assert.equal(outcome.state, 'returned');
      assert.equal(outcome.workId, scopeId);
      assert.equal(outcome.result.status, 'verified');
      assert.equal(outcome.result.fileSha256, expectedSha256);
    }
    assert.equal(executions, 1);
    const seen = await call({ operation: 'observe-correction', headers: { 'x-fixture-assertion': 'verified' } });
    assert.equal(seen.status, 200);
    assert.equal(seen.body.attempt.attemptId, attemptId);
    assert.equal(seen.body.runnerState, 'result-verified');
    assert.deepEqual(seen.body.attempt.dispatch, { status: 'accepted', outcome: 'verified' });
    assert.deepEqual(await run(), { state: 'idle', replayed: loseResultAck ? 1 : 0 });
    assert.deepEqual(outbox.pending(), []);
    assert.deepEqual(actions, loseResultAck ? ['claim', 'start', 'result', 'result', 'claim'] :
      ['claim', 'start', 'result', 'claim']);
    assert.equal(executions, 1);
    assert.deepEqual(await call({ operation: 'observe-correction', headers: { 'x-fixture-assertion': 'verified' } }), seen);
    queue.close();
    queue = undefined;
    assert.equal((await call()).status, 503);
  } finally {
    await runtime?.close();
    queue?.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('actual local runtime requires external authorization and records the registered runner ACK',
  () => exerciseTrustedReview());

test('actual local runtime completes the registered correction with Git',
  { skip: !process.env.HUB_GIT_TEST_EXE && 'Set HUB_GIT_TEST_EXE to an absolute local Git executable' },
  () => exerciseTrustedReview(process.env.HUB_GIT_TEST_EXE));

test('actual local runtime observes the durable result before a lost ACK is replayed',
  { skip: !process.env.HUB_GIT_TEST_EXE && 'Set HUB_GIT_TEST_EXE to an absolute local Git executable' },
  () => exerciseTrustedReview(process.env.HUB_GIT_TEST_EXE, true));
