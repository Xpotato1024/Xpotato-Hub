import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CORRECTION_PROFILE, gitScope } from './git-contract.mjs';
import { createRegisteredCorrectionMxc } from './registered-correction-mxc.mjs';
import { runOnce } from './runner.mjs';
import { CORRECTION_PROFILE as SOURCE_PROFILE, SOURCE_CORRECTION_DIFF_KIND } from './source-correction.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const before = 'before\n';
const after = '修正後\n';
const now = 100;
const workId = 'fixture-correction';
const release = Object.freeze({
  runner: 'fixture-runner', fingerprint: Array(32).fill('A1').join(':'), repoId: 'fixture', taskId: 'fixture-task',
  attemptId: `correction:${'a'.repeat(64)}`, repositoryId: '123', prId: '456', number: 7, headSha: 'b'.repeat(40),
  file: 'marker.txt', expectedBytes: Buffer.byteLength(after), expectedSha256: hash(after),
  releasedAt: now, expiresAt: now + 50,
});
const approval = Object.freeze({
  taskId: release.taskId, attemptId: release.attemptId, repositoryId: release.repositoryId, prId: release.prId,
  number: release.number, headSha: release.headSha, repository: 'fixture-owner/public-fixture',
  ownerId: '101', installationId: '102', baseSha: 'd'.repeat(40),
});
const observation = Object.freeze({
  status: 'observed', pullState: 'open', repository: approval.repository, number: approval.number,
  repositoryId: 123, pullId: 456, ownerId: 101, installationId: 102, headSha: approval.headSha,
  baseSha: approval.baseSha, observedAt: now, expiresAt: now + 25,
});
const start = Object.freeze({
  policy: hash('workspace'), file: release.file, preEditHeadSha: release.headSha, preEditSha256: hash(before),
  diffArtifactKind: SOURCE_CORRECTION_DIFF_KIND,
});
const diffSha256 = hash('fixture patch');
const end = Object.freeze({
  profile: SOURCE_PROFILE, binding: release, preEditHeadSha: release.headSha, changedPaths: [release.file],
  fileSha256: release.expectedSha256, diffSha256,
  diffArtifact: { kind: SOURCE_CORRECTION_DIFF_KIND, sha256: diffSha256, byteLength: 13 },
});
const failed = { status: 'verification-failed' };

function fixture() {
  const calls = [];
  const invocations = [];
  const controller = new AbortController();
  const { signal } = controller;
  const state = { time: now, observation };
  const clock = () => state.time;
  const held = Object.freeze({
    workId, approval, release, before, after, observe: () => state.observation,
    async withVerifiedWorkspace(binding, callback, actualSignal) {
      assert.deepEqual(binding, release);
      assert.equal(actualSignal, signal);
      calls.push('open');
      const workspace = Object.freeze({
        release: state.workspaceRelease ?? release,
        prepare(candidate) {
          assert.deepEqual(candidate, release);
          calls.push('measure');
          return state.start ?? start;
        },
        finish(candidate, measured) {
          assert.deepEqual(candidate, release);
          assert.deepEqual(measured, start);
          calls.push('finish');
          return state.end ?? end;
        },
      });
      state.workspace = workspace;
      try {
        await callback(workspace);
      } finally {
        calls.push('close');
      }
    },
    invokeHeldCodex(descriptor, workspace, actualSignal) {
      invocations.push({ descriptor, workspace, actualSignal });
      calls.push('dispatch');
      if (state.abortDuringDispatch) controller.abort();
      if (state.throwDuringDispatch) throw new Error('fixture dispatch error');
      return state.receipt ?? { status: 'completed', counts: {
        fileChangeCompleted: 1, failed: 0, unknown: 0, shell: 0, otherTool: 0,
      } };
    },
  });
  const correction = createRegisteredCorrectionMxc(held, { clock });
  return { calls, invocations, signal, state, clock, held, correction,
    prepare: () => correction.prepare(release, signal),
    complete: measured => correction.complete(release, measured, signal) };
}

test('runOnce dispatches the fixed descriptor inside the remeasured lease after start acknowledgement', async () => {
  const trial = fixture();
  let saved;
  const outbox = { pending: () => [], hasStart: () => false, reserveStart: () => true,
    save: envelope => { saved = envelope; }, ack: () => {} };
  const attemptId = 'fixture-runner-attempt';
  const outcome = await runOnce(async (action, body) => {
    trial.calls.push(action);
    if (action === 'claim') {
      assert.deepEqual(body, { correctionProfile: CORRECTION_PROFILE });
      return { workId, attemptId, release, profile: CORRECTION_PROFILE, scope: gitScope(release.repoId),
        receipt: { status: 'claimed', requestId: attemptId, expectedRevision: 0, revision: 1 }, startedAt: null };
    }
    if (action === 'start') return { startedAt: now };
    assert.deepEqual(body, saved);
    return { workId, attemptId, completedAt: now };
  }, outbox, () => assert.fail('generic launch'),
  { heldCorrection: trial.held, clock: trial.clock, signal: trial.signal });
  assert.deepEqual(trial.calls, ['claim', 'open', 'measure', 'close', 'start',
    'open', 'measure', 'dispatch', 'finish', 'close', 'result']);
  assert.equal(trial.invocations.length, 1);
  const { descriptor, workspace, actualSignal } = trial.invocations[0];
  assert.equal(workspace, trial.state.workspace);
  assert.equal(actualSignal, trial.signal);
  assert.ok(Object.isFrozen(descriptor) && Object.isFrozen(descriptor.args));
  assert.deepEqual(descriptor.args, [
    '-a', 'never', 'exec', '-s', 'workspace-write', '--ephemeral', '--ignore-user-config', '--ignore-rules',
    '-c', 'windows.sandbox="mxc"', '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'web_search="disabled"', '--disable', 'shell_tool', '--disable', 'plugins',
    '--disable', 'remote_plugin', '--disable', 'skill_mcp_dependency_install', '--json', '-',
  ]);
  assert.equal(descriptor.shell, false);
  assert.match(descriptor.input, /Call apply_patch exactly once/u);
  assert.deepEqual(Object.keys(descriptor), ['args', 'shell', 'input']);
  assert.deepEqual(JSON.parse(descriptor.input.split('\n')[1]), { file: release.file, before, after });
  assert.deepEqual(outcome, { state: 'returned', workId, result: {
    status: 'verified', headSha: release.headSha, changedPaths: [release.file],
    fileBytes: release.expectedBytes, fileSha256: release.expectedSha256, diffSha256,
  } });
});

test('runOnce rejects malformed or conflicting held options before any request or outbox access', async () => {
  const trial = fixture();
  for (const options of [
    { heldCorrection: undefined }, { heldCorrection: {} },
    { heldCorrection: trial.held, correction: trial.correction },
    { heldCorrection: trial.held, correction: undefined },
  ]) {
    await assert.rejects(runOnce(() => assert.fail('remote request'), {
      pending: () => assert.fail('outbox access'),
    }, () => assert.fail('generic launch'), options), TypeError);
  }
});

test('held correction result is replayed without a second dispatch after a lost acknowledgement', async () => {
  const trial = fixture();
  let saved;
  let loseResult = true;
  const attemptId = 'fixture-runner-attempt';
  const outbox = { pending: () => saved ? [saved] : [], hasStart: () => false, reserveStart: () => true,
    save: envelope => { saved = envelope; }, ack: () => { saved = undefined; } };
  let claimed = false;
  const request = async action => {
    if (action === 'claim') {
      if (claimed) return null;
      claimed = true;
      return { workId, attemptId, release, profile: CORRECTION_PROFILE, scope: gitScope(release.repoId),
        receipt: { status: 'claimed', requestId: attemptId, expectedRevision: 0, revision: 1 }, startedAt: null };
    }
    if (action === 'start') return { startedAt: now };
    if (loseResult) { loseResult = false; throw new Error('lost acknowledgement'); }
    return { workId, attemptId, completedAt: now };
  };
  const run = () => runOnce(request, outbox, () => assert.fail('generic launch'),
    { heldCorrection: trial.held, clock: trial.clock, signal: trial.signal });
  await assert.rejects(run(), /lost acknowledgement/u);
  assert.deepEqual(await run(), { state: 'idle', replayed: 1 });
  assert.equal(trial.invocations.length, 1);
});

test('missing capability or unsealed text keeps the adapter disabled', () => {
  const { held } = fixture();
  for (const candidate of [undefined, { ...held }, ...[
    { invokeHeldCodex: undefined }, { withVerifiedWorkspace: undefined }, { observe: undefined },
    { before: 'bad\r\n' }, { before: 'x'.repeat(16 * 1024 + 1) }, { after: 'wrong' },
    { after: after.trimEnd(), release: { ...release, expectedBytes: Buffer.byteLength(after.trimEnd()), expectedSha256: hash(after.trimEnd()) } },
  ].map(overrides => Object.freeze({ ...held, ...overrides }))]) {
    assert.equal(createRegisteredCorrectionMxc(candidate), null);
  }
});

test('wrong release, missing observation, or mismatched before measurement prevents preparation', async () => {
  const trial = fixture();
  assert.equal(await trial.correction.prepare({ ...release, file: 'other.txt' }, trial.signal), null);
  trial.state.observation = null;
  assert.equal(await trial.prepare(), null);
  assert.deepEqual(trial.calls, []);
  trial.state.observation = observation;
  trial.state.start = { ...start, preEditSha256: hash('wrong') };
  assert.equal(await trial.prepare(), null);
  assert.deepEqual(trial.calls, ['open', 'measure', 'close']);
});

test('a workspace callback retained past the end of its lease cannot measure or dispatch', async () => {
  const { held, clock, signal } = fixture();
  let callback;
  const correction = createRegisteredCorrectionMxc(Object.freeze({
    ...held, withVerifiedWorkspace: (_release, operation) => { callback = operation; },
  }), { clock });
  assert.equal(await correction.prepare(release, signal), null);
  await callback(Object.freeze({
    release, prepare: () => assert.fail('measurement outside lease'), finish: () => assert.fail('finish outside lease'),
  }));
});

test('completion fails closed on changed bindings, cancellation, or invalid finish measurements', async t => {
  const scenarios = [
    ['expired observation', { time: observation.expiresAt }, 0],
    ['wrong workspace', { workspaceRelease: { ...release, attemptId: `correction:${'c'.repeat(64)}` } }, 0],
    ['changed workspace policy', { start: { ...start, policy: hash('different workspace') } }, 0],
    ['cancelled dispatcher', { abortDuringDispatch: true }, 1],
    ['failed dispatcher', { throwDuringDispatch: true }, 1],
    ['missing counts', { receipt: { status: 'completed' } }, 1],
    ['no-op', { receipt: { status: 'completed', counts: { fileChangeCompleted: 0, failed: 0, unknown: 0, shell: 0, otherTool: 0 } } }, 1],
    ['failed event', { receipt: { status: 'completed', counts: { fileChangeCompleted: 1, failed: 1, unknown: 0, shell: 0, otherTool: 0 } } }, 1],
    ['unknown event', { receipt: { status: 'completed', counts: { fileChangeCompleted: 1, failed: 0, unknown: 1, shell: 0, otherTool: 0 } } }, 1],
    ['shell event', { receipt: { status: 'completed', counts: { fileChangeCompleted: 1, failed: 0, unknown: 0, shell: 1, otherTool: 0 } } }, 1],
    ['wrong finish binding', { end: { ...end, binding: { ...release, prId: '789' } } }, 1],
    ['extra changed path', { end: { ...end, changedPaths: [release.file, 'other.txt'] } }, 1],
    ['wrong content', { end: { ...end, fileSha256: hash('wrong') } }, 1],
    ['wrong diff seal', { end: { ...end, diffArtifact: { ...end.diffArtifact, sha256: hash('wrong') } } }, 1],
  ];
  for (const [name, overrides, invocations] of scenarios) {
    await t.test(name, async () => {
      const trial = fixture();
      const measured = await trial.prepare();
      assert.deepEqual(measured, start);
      assert.deepEqual(await trial.complete({ ...measured }), failed);
      Object.assign(trial.state, overrides);
      assert.deepEqual(await trial.complete(measured), failed);
      assert.deepEqual(await trial.complete(measured), failed);
      assert.equal(trial.invocations.length, invocations);
      if (overrides.abortDuringDispatch || overrides.throwDuringDispatch) assert.ok(!trial.calls.includes('finish'));
    });
  }
});
