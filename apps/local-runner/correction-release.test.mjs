import assert from 'node:assert/strict';
import test from 'node:test';
import { openHub } from './storage.mjs';

test('an identical correction release returns the existing receipt only while authorized and fresh', (t) => {
  let now = 1_000;
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  const fingerprint = Array(32).fill('AB').join(':');
  const runner = 'sample-runner';
  const repoId = 'sample-repo';
  hub.join({ fingerprint, validFrom: 0, validTo: 60_000 }, hub.invite(runner).token);
  hub.approve(runner, fingerprint);
  hub.approveGit(runner, fingerprint, repoId);
  const release = { runner, fingerprint, repoId, taskId: 'fixture-task',
    attemptId: 'correction:' + 'a'.repeat(64), repositoryId: '1', prId: '2', number: 3,
    headSha: 'b'.repeat(40), file: 'fixture.txt', expectedBytes: 1, expectedSha256: 'c'.repeat(64),
    releasedAt: now, expiresAt: now + 1_000 };
  const accepted = hub.releaseCorrection('fixture-work', release);
  assert.deepEqual(hub.releaseCorrection('fixture-work', { ...release }), accepted);
  assert.equal(hub.inspect().tasks.length, 1);
  assert.throws(() => hub.releaseCorrection('other-work', release), { status: 409 });
  assert.throws(() => hub.releaseCorrection('fixture-work', { ...release, headSha: 'd'.repeat(40) }),
    { status: 409 });
  now = release.expiresAt;
  assert.throws(() => hub.releaseCorrection('fixture-work', release), { status: 409, message: 'Correction release is not fresh' });
  hub.revoke(runner);
  assert.throws(() => hub.releaseCorrection('fixture-work', release), { status: 403 });
  assert.equal(hub.inspect().tasks.length, 1);
});
