import assert from 'node:assert/strict';
import test from 'node:test';
import { CORRECTION_PROFILE } from './git-contract.mjs';
import { openHub } from './storage.mjs';

test('a previous correction receipt cannot identify or complete a subsequent release', t => {
  const hub = openHub(':memory:', () => 1_000);
  t.after(() => hub.close());
  const runner = 'fixture-runner';
  const fingerprint = Array(32).fill('AB').join(':');
  const identity = { fingerprint, validFrom: 0, validTo: 10_000 };
  const first = { runner, fingerprint, repoId: 'fixture-repo', taskId: 'fixture-task',
    attemptId: `correction:${'a'.repeat(64)}`, repositoryId: '1', prId: '2', number: 3,
    headSha: 'b'.repeat(40), file: 'fixture.txt', expectedBytes: 1, expectedSha256: 'c'.repeat(64),
    releasedAt: 1_000, expiresAt: 2_000 };
  const second = { ...first, attemptId: `correction:${'d'.repeat(64)}`, headSha: 'e'.repeat(40) };
  hub.join(identity, hub.invite(runner).token);
  hub.approve(runner, fingerprint);
  hub.approveGit(runner, fingerprint, first.repoId);
  hub.releaseCorrection('first-work', first);
  assert.throws(() => hub.releaseCorrection('second-work', second), { status: 409 });

  const firstClaim = hub.claim(identity, undefined, undefined, CORRECTION_PROFILE);
  hub.start(identity, 'first-work', firstClaim.attemptId, true);
  const result = { status: 'verification-failed' };
  const firstReceipt = hub.result(identity, 'first-work', firstClaim.attemptId, result, true);
  const firstOutcome = hub.readCorrectionOutcome('first-work', first);
  assert.equal(firstOutcome.completedAt, firstReceipt.completedAt);
  hub.releaseCorrection('second-work', second);
  assert.throws(() => hub.readCorrectionOutcome('second-work', first), { status: 409 });
  assert.throws(() => hub.readCorrectionOutcome('first-work', second), { status: 409 });
  const secondClaim = hub.claim(identity, undefined, undefined, CORRECTION_PROFILE);
  assert.notEqual(secondClaim.attemptId, firstClaim.attemptId);
  hub.start(identity, 'second-work', secondClaim.attemptId, true);
  assert.throws(() => hub.result(identity, 'second-work', firstClaim.attemptId, result, true), { status: 404 });
  assert.deepEqual(hub.readCorrectionOutcome('second-work', second), { status: 'running' });
  assert.deepEqual(hub.result(identity, 'first-work', firstClaim.attemptId, result, true), firstReceipt);
  assert.deepEqual(hub.readCorrectionOutcome('first-work', first), firstOutcome);
  hub.result(identity, 'second-work', secondClaim.attemptId, result, true);
  assert.equal(hub.readCorrectionOutcome('second-work', second).attemptId, secondClaim.attemptId);
});
