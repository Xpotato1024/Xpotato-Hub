import assert from 'node:assert/strict';
import test from 'node:test';
import { CORRECTION_PROFILE } from './git-contract.mjs';
import { registeredCorrectionIsEligible } from './registered-correction.mjs';
import { runOnce } from './runner.mjs';
import { openOutbox } from './sqlite.mjs';
import { openHub } from './storage.mjs';

const releasedAt = 10_000;
const release = Object.freeze({
  runner: 'fixture-runner', fingerprint: Array(32).fill('A1').join(':'), repoId: 'fixture', taskId: 'fixture-task',
  attemptId: `correction:${'a'.repeat(64)}`, repositoryId: '123', prId: '456', number: 7, headSha: 'b'.repeat(40),
  file: 'marker.txt', expectedBytes: 4, expectedSha256: 'c'.repeat(64), releasedAt, expiresAt: releasedAt + 50,
});
const approval = Object.freeze({
  taskId: release.taskId, attemptId: release.attemptId, repositoryId: release.repositoryId, prId: release.prId,
  number: release.number, headSha: release.headSha, repository: 'fixture-owner/public-fixture',
  ownerId: '101', installationId: '102', baseSha: 'd'.repeat(40),
});
const observation = Object.freeze({
  status: 'observed', pullState: 'open', repository: approval.repository, number: approval.number,
  repositoryId: 123, pullId: 456, ownerId: 101, installationId: 102, headSha: approval.headSha,
  baseSha: approval.baseSha, observedAt: releasedAt - 1, expiresAt: releasedAt + 25,
});
const workId = 'fixture-correction';

test('eligibility requires the exact approved owner, installation, repository, PR, base and head', () => {
  assert.equal(registeredCorrectionIsEligible(approval, release, observation, releasedAt), true);
  assert.equal(registeredCorrectionIsEligible(approval, release, { ...observation, status: 'no-checks' }, releasedAt), true);
  assert.equal(registeredCorrectionIsEligible(approval, release, null, releasedAt), false);
  for (const [key, value] of Object.entries({
    status: 'unavailable', pullState: 'closed', repository: 'other/public-fixture', number: 8, repositoryId: 124,
    pullId: 457, ownerId: 103, installationId: 104, baseSha: 'e'.repeat(40), headSha: 'f'.repeat(40),
  })) {
    assert.equal(registeredCorrectionIsEligible(approval, release, { ...observation, [key]: value }, releasedAt), false, key);
  }
  for (const [key, value] of Object.entries({ taskId: 'other-task', attemptId: `correction:${'f'.repeat(64)}`,
    repositoryId: '124', prId: '457', number: 8, headSha: 'f'.repeat(40) })) {
    assert.equal(registeredCorrectionIsEligible(approval, { ...release, [key]: value }, observation, releasedAt), false, key);
  }
  for (const baseSha of [undefined, approval.headSha, approval.baseSha.slice(0, 7)]) {
    assert.equal(registeredCorrectionIsEligible({ ...approval, baseSha }, release,
      { ...observation, baseSha }, releasedAt), false);
  }
});

function fixture(t) {
  let now = releasedAt;
  const clock = () => now;
  const hub = openHub(':memory:', clock);
  const outbox = openOutbox(':memory:');
  t.after(() => { outbox.close(); hub.close(); });
  const identity = { fingerprint: release.fingerprint, validFrom: now - 1, validTo: now + 1000 };
  hub.join(identity, hub.invite(release.runner).token);
  hub.approve(release.runner, identity.fingerprint);
  hub.approveGit(release.runner, identity.fingerprint, release.repoId);
  return {
    hub, outbox, clock, advanceTo: value => { now = value; },
    establishSlot(current) {
      if (!registeredCorrectionIsEligible(approval, release, current, clock())) return false;
      hub.releaseCorrection(workId, release);
      return true;
    },
    claim: () => hub.claim(identity, undefined, undefined, CORRECTION_PROFILE),
    start: body => hub.start(identity, body.workId, body.attemptId, true),
    result: body => hub.result(identity, body.workId, body.attemptId, body.result, true),
  };
}

test('slot establishment rechecks the owner and both revisions after eligibility', t => {
  const trial = fixture(t);
  assert.equal(registeredCorrectionIsEligible(approval, release, observation, trial.clock()), true);
  for (const changed of [{ ownerId: 103 }, { baseSha: 'e'.repeat(40) }, { headSha: 'f'.repeat(40) }]) {
    assert.equal(trial.establishSlot({ ...observation, ...changed }), false);
    assert.equal(trial.claim(), null);
  }
  assert.deepEqual(trial.hub.inspect().tasks, []);
  assert.equal(trial.establishSlot(observation), true);
  assert.deepEqual(trial.claim().release, release);
});

test('release and observation expiry each fence slot establishment at the exact boundary', t => {
  const trial = fixture(t);
  assert.equal(registeredCorrectionIsEligible(approval, release, observation, releasedAt - 1), false);
  assert.equal(registeredCorrectionIsEligible(approval, release,
    { ...observation, observedAt: releasedAt + 1 }, releasedAt), false);

  for (const current of [observation, { ...observation, expiresAt: release.expiresAt + 1 }]) {
    const deadline = Math.min(current.expiresAt, release.expiresAt);
    trial.advanceTo(deadline - 1);
    assert.equal(registeredCorrectionIsEligible(approval, release, current, trial.clock()), true);
    trial.advanceTo(deadline);
    assert.equal(trial.establishSlot(current), false);
    assert.equal(trial.claim(), null);
  }
  assert.deepEqual(trial.hub.inspect().tasks, []);
});

const noFallback = () => assert.fail('registered correction must not launch the generic worker');

test('registered Runner preflight consumes fresh bound observations at each execution boundary', async t => {
  for (const scenario of ['valid', 'missing', 'mutable-approval', 'mismatch', 'stale-before-start', 'stale-after-start']) {
    await t.test(scenario, async t => {
      const trial = fixture(t);
      assert.equal(trial.establishSlot(observation), true);
      const actions = [];
      let observations = 0;
      let preparations = 0;
      let completions = 0;
      const correction = {
        route: 'registered', workId, release,
        approval: scenario === 'mutable-approval' ? { ...approval } : approval,
        observe: scenario === 'missing' ? undefined : async () => {
          observations++;
          if (scenario === 'mismatch') return { ...observation, ownerId: 999 };
          if ((scenario === 'stale-before-start' && observations === 2) ||
              (scenario === 'stale-after-start' && observations === 3)) return { ...observation, expiresAt: trial.clock() };
          return observation;
        },
        prepare: async () => { preparations++; return {}; },
        complete: async () => { completions++; return { status: 'verification-failed' }; },
      };
      const request = async (action, body) => {
        actions.push(action);
        if (action === 'claim') return trial.claim();
        if (action === 'start') return trial.start(body);
        return trial.result(body);
      };
      const outcome = await runOnce(request, trial.outbox, noFallback, { correction, clock: trial.clock });
      const started = scenario === 'valid' || scenario === 'stale-after-start';
      assert.equal(outcome.state, started ? 'returned' : 'correction-preflight-rejected');
      assert.deepEqual(actions, started ? ['claim', 'start', 'result'] : ['claim']);
      assert.equal(preparations, ['valid', 'stale-before-start', 'stale-after-start'].includes(scenario) ? 1 : 0);
      assert.equal(completions, scenario === 'valid' ? 1 : 0);
      assert.equal(observations, scenario === 'valid' || scenario === 'stale-after-start' ? 3
        : scenario === 'stale-before-start' ? 2 : scenario === 'mismatch' ? 1 : 0);
    });
  }
});

test('an unspecified correction route fails closed before preparation or start', async t => {
  const trial = fixture(t);
  assert.equal(trial.establishSlot(observation), true);
  const actions = [];
  const outcome = await runOnce(async action => { actions.push(action); return trial.claim(); }, trial.outbox, noFallback, {
    correction: { workId, release, prepare: noFallback }, clock: trial.clock,
  });
  assert.equal(outcome.state, 'correction-preflight-rejected');
  assert.deepEqual(actions, ['claim']);
});

test('legacy pilot route fails closed with otherwise valid registered configuration', async t => {
  const trial = fixture(t);
  assert.equal(trial.establishSlot(observation), true);
  const actions = [];
  const outcome = await runOnce(async action => { actions.push(action); return trial.claim(); }, trial.outbox, noFallback, {
    correction: { route: 'legacy-pilot', workId, release, approval, observe: async () => observation,
      prepare: noFallback, complete: noFallback }, clock: trial.clock,
  });
  assert.equal(outcome.state, 'correction-preflight-rejected');
  assert.deepEqual(actions, ['claim']);
  assert.equal(trial.hub.inspect().tasks[0].startedAt, null);
});

for (const afterStart of [false, true]) {
  test(`expiry ${afterStart ? 'before receipt of' : 'before requesting'} the start ACK prevents launch`, async t => {
    const trial = fixture(t);
    assert.equal(trial.establishSlot(observation), true);
    const { attemptId } = trial.claim();
    const actions = [];
    let completions = 0;
    const correction = {
      route: 'registered', workId, release, approval,
      observe: async () => ({ ...observation, observedAt: trial.clock(), expiresAt: trial.clock() + 1 }),
      async prepare() {
        if (!afterStart) trial.advanceTo(release.expiresAt);
        return {};
      },
      async complete() {
        completions++;
        return { status: 'verification-failed' };
      },
    };
    const request = async (action, body) => {
      actions.push(action);
      if (action === 'claim') return trial.claim();
      if (action === 'start') {
        const receipt = trial.start(body);
        trial.advanceTo(release.expiresAt);
        return receipt;
      }
      assert.equal(action, 'result');
      assert.deepEqual(body.result, { status: 'verification-failed' });
      return trial.result(body);
    };
    const outcome = await runOnce(request, trial.outbox, noFallback, { correction, clock: trial.clock });
    assert.deepEqual(outcome, afterStart ? { state: 'returned', workId, result: { status: 'verification-failed' } }
      : { state: 'correction-preflight-rejected', workId });
    assert.deepEqual(actions, afterStart ? ['claim', 'start', 'result'] : ['claim']);
    assert.equal(trial.hub.inspect().tasks[0].startedAt, afterStart ? releasedAt : null);
    assert.equal(trial.outbox.hasStart(attemptId), false);
    assert.equal(completions, 0);
  });
}

for (const startRecorded of [false, true]) {
  test(`lost start ACK ${startRecorded ? 'after' : 'before'} Hub recording cannot launch a correction`, async t => {
    const trial = fixture(t);
    assert.equal(trial.establishSlot(observation), true);
    const { attemptId } = trial.claim();
    const actions = [];
    let completions = 0;
    const correction = { route: 'registered', workId, release, approval,
      observe: async () => ({ ...observation, observedAt: trial.clock(), expiresAt: trial.clock() + 1 }), prepare: async () => ({}),
      complete: async () => { completions++; return { status: 'verification-failed' }; } };
    const request = async (action, body) => {
      actions.push(action);
      if (action === 'claim') return trial.claim();
      assert.equal(action, 'start');
      assert.equal(trial.outbox.hasStart(attemptId), true);
      if (startRecorded) trial.start(body);
      throw new Error('fixture lost the start ACK');
    };
    const run = () => runOnce(request, trial.outbox, noFallback, { correction, clock: trial.clock });
    await assert.rejects(run(), { message: 'fixture lost the start ACK', startUncertain: workId });
    assert.deepEqual(await run(), { state: 'start-uncertain', workId });
    assert.deepEqual(actions, ['claim', 'start', 'claim']);
    assert.equal(trial.hub.inspect().tasks[0].startedAt, startRecorded ? releasedAt : null);
    assert.equal(trial.outbox.hasStart(attemptId), true);
    assert.deepEqual(trial.outbox.pending(), []);
    assert.equal(completions, 0);
  });
}

test('lost result ACK replays verified evidence without a second correction launch', async t => {
  const trial = fixture(t);
  assert.equal(trial.establishSlot(observation), true);
  const actions = [];
  const receipts = [];
  let completions = 0;
  const result = { status: 'verified', headSha: release.headSha, changedPaths: [release.file],
    fileBytes: release.expectedBytes, fileSha256: release.expectedSha256, diffSha256: 'e'.repeat(64) };
  const correction = { route: 'registered', workId, release, approval,
      observe: async () => ({ ...observation, observedAt: trial.clock(), expiresAt: trial.clock() + 1 }), prepare: async () => ({}),
    complete: async () => { completions++; return result; } };
  const request = async (action, body) => {
    actions.push(action);
    if (action === 'claim') return trial.claim();
    if (action === 'start') return trial.start(body);
    assert.equal(action, 'result');
    assert.deepEqual(body.result, result);
    const receipt = trial.result(body);
    receipts.push(receipt);
    if (receipts.length === 1) throw new Error('fixture lost the result ACK');
    return receipt;
  };
  const run = () => runOnce(request, trial.outbox, noFallback, { correction, clock: trial.clock });
  await assert.rejects(run(), /fixture lost the result ACK/);
  assert.equal(trial.outbox.pending().length, 1);
  assert.deepEqual(await run(), { state: 'idle', replayed: 1 });
  assert.deepEqual(actions, ['claim', 'start', 'result', 'result', 'claim']);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.deepEqual(trial.hub.inspect().tasks[0].result, result);
  assert.deepEqual(trial.outbox.pending(), []);
  assert.equal(completions, 1);
});
