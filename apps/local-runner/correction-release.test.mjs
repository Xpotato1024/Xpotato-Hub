import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CORRECTION_PROFILE } from './git-contract.mjs';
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

test('correction readback requires the exact release and distinguishes completion from failed output', t => {
  let now = 1_000;
  const directory = mkdtempSync(join(tmpdir(), 'hub-correction-read-'));
  const path = join(directory, 'runner.sqlite');
  const hub = openHub(path, () => now);
  const viewer = openHub(path, () => now, { existing: true, readOnly: true });
  const observer = openHub(path, () => now, { existing: true });
  t.after(() => { observer.close(); viewer.close(); hub.close(); rmSync(directory, { recursive: true, force: true }); });
  const fingerprint = Array(32).fill('AB').join(':');
  const identity = { fingerprint, validFrom: 0, validTo: 60_000 };
  const runner = 'sample-runner';
  const repoId = 'sample-repo';
  hub.join(identity, hub.invite(runner).token);
  hub.approve(runner, fingerprint);
  hub.approveGit(runner, fingerprint, repoId);
  const release = { runner, fingerprint, repoId, taskId: 'fixture-task',
    attemptId: 'correction:' + 'a'.repeat(64), repositoryId: '1', prId: '2', number: 3,
    headSha: 'b'.repeat(40), file: 'fixture.txt', expectedBytes: 1, expectedSha256: 'c'.repeat(64),
    releasedAt: now, expiresAt: now + 1_000 };
  assert.equal(hub.readCorrectionOutcome('missing-work', release), null);
  const workId = 'fixture-work';
  hub.releaseCorrection(workId, release);
  const writer = new DatabaseSync(path);
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.deepEqual(viewer.readCorrectionOutcome(workId, release), { status: 'pending' });
    assert.deepEqual(observer.readCorrectionOutcome(workId, release), { status: 'pending' });
  } finally {
    writer.close(); // Roll back the empty reservation.
  }
  assert.throws(() => hub.readCorrectionOutcome(workId, { ...release, headSha: 'd'.repeat(40) }), { status: 409 });
  const { attemptId } = hub.claim(identity, undefined, undefined, CORRECTION_PROFILE);
  hub.start(identity, workId, attemptId, true);
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), { status: 'running' });
  now = release.expiresAt + 1;
  const result = { status: 'verification-failed' };
  hub.result(identity, workId, attemptId, result, true);
  assert.deepEqual(hub.readCorrectionOutcome(workId, release),
    { status: 'verification-failed', workId, attemptId, startedAt: 1_000, completedAt: now, result });
  const verified = { ...release, attemptId: 'correction:' + 'e'.repeat(64), releasedAt: now, expiresAt: now + 1_000 };
  const verifiedWork = 'verified-work';
  hub.releaseCorrection(verifiedWork, verified);
  const assigned = hub.claim(identity, undefined, undefined, CORRECTION_PROFILE);
  hub.start(identity, verifiedWork, assigned.attemptId, true);
  const valid = { status: 'verified', headSha: verified.headSha, changedPaths: [verified.file],
    fileBytes: verified.expectedBytes, fileSha256: verified.expectedSha256, diffSha256: 'f'.repeat(64) };
  hub.result(identity, verifiedWork, assigned.attemptId, valid, true);
  const outcome = hub.readCorrectionOutcome(verifiedWork, verified);
  assert.equal(outcome.status, 'verified');
  assert.equal(outcome.attemptId, assigned.attemptId);
  assert.deepEqual(outcome.result, valid);
  const expiring = { ...verified, attemptId: 'correction:' + 'd'.repeat(64) };
  hub.releaseCorrection('expiring-work', expiring);
  now = expiring.expiresAt;
  assert.deepEqual(hub.readCorrectionOutcome('expiring-work', expiring), { status: 'expired-unstarted' });
  hub.revoke(runner);
  assert.throws(() => viewer.readCorrectionOutcome(verifiedWork, verified), { status: 403 });
});
