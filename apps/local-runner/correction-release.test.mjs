import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CORRECTION_PROFILE } from './git-contract.mjs';
import { sumBrief } from './protocol.mjs';
import { runOnce } from './runner.mjs';
import { openOutbox } from './sqlite.mjs';
import { openHub } from './storage.mjs';

function fixture(t) {
  let now = 1_000;
  const clock = () => now;
  const hub = openHub(':memory:', clock);
  t.after(() => hub.close());
  const runner = 'sample-runner';
  const repoId = 'sample-repo';
  const fingerprint = Array(32).fill('AB').join(':');
  const identity = { fingerprint, validFrom: 0, validTo: 4_000 };
  const release = { runner, fingerprint, repoId, taskId: 'fixture-task',
    attemptId: `correction:${'a'.repeat(64)}`, repositoryId: '1', prId: '2', number: 3,
    headSha: 'b'.repeat(40), file: 'fixture.txt', expectedBytes: 1, expectedSha256: 'c'.repeat(64),
    releasedAt: now, expiresAt: 2_000 };
  hub.join(identity, hub.invite(runner).token);
  hub.approve(runner, fingerprint);
  return { hub, release, identity, clock, setTime: time => { now = time; } };
}

test('only an identical and currently authorized correction release can replay the queue receipt', t => {
  const { hub, release, setTime, identity } = fixture(t);
  const workId = 'fixture-work';
  assert.throws(() => hub.releaseCorrection(workId, release), { status: 403 });
  hub.approveGit(release.runner, identity.fingerprint, release.repoId);
  const receipt = hub.releaseCorrection(workId, release);
  const [assignment] = hub.inspect().tasks;
  assert.deepEqual(hub.releaseCorrection(workId, { ...release }), receipt);
  assert.throws(() => hub.releaseCorrection('other-work', release), { status: 409 });
  assert.throws(() => hub.releaseCorrection(workId, { ...release, headSha: 'd'.repeat(40) }), { status: 409 });
  assert.throws(() => hub.releaseCorrection(workId, { ...release, expiresAt: release.expiresAt - 1 }), { status: 409 });
  assert.throws(() => hub.releaseCorrection(workId, { ...release, fingerprint: Array(32).fill('CD').join(':') }),
    { status: 403 });
  setTime(release.expiresAt);
  assert.throws(() => hub.releaseCorrection(workId, release), { status: 409, message: 'Correction release is not fresh' });
  setTime(release.releasedAt + 1);
  hub.revoke(release.runner);
  assert.throws(() => hub.releaseCorrection(workId, release), { status: 403 });
  assert.deepEqual(hub.inspect().tasks, [assignment]);
});

test('Runner result outbox recovers a lost acknowledgement without running the correction again', async t => {
  const { hub, release, identity, clock, setTime } = fixture(t);
  const workId = 'fixture-work';
  const outbox = openOutbox(':memory:');
  t.after(() => outbox.close());
  hub.approveGit(release.runner, identity.fingerprint, release.repoId);
  hub.releaseCorrection(workId, release);
  const result = { status: 'verified', headSha: release.headSha, changedPaths: [release.file],
    fileBytes: release.expectedBytes, fileSha256: release.expectedSha256, diffSha256: 'f'.repeat(64) };
  let completions = 0;
  const approval = Object.freeze({ taskId: release.taskId, attemptId: release.attemptId,
    repositoryId: release.repositoryId, prId: release.prId, number: release.number, headSha: release.headSha,
    repository: 'fixture-owner/fixture-repo', ownerId: '4', installationId: '5', baseSha: 'd'.repeat(40) });
  const correction = { route: 'registered', workId, release, approval,
    observe: async () => ({ status: 'observed', pullState: 'open', repository: approval.repository,
      number: approval.number, repositoryId: approval.repositoryId, pullId: approval.prId, ownerId: approval.ownerId,
      installationId: approval.installationId, baseSha: approval.baseSha, headSha: approval.headSha,
      observedAt: clock(), expiresAt: clock() + 1 }),
    prepare: () => ({}), complete: () => { ++completions; return result; } };
  const launch = () => assert.fail('unexpected arithmetic launch');
  let receipt;
  let loseReceipt = true;
  const request = async (action, body) => {
    if (action === 'claim') return hub.claim(identity, undefined, undefined, body.correctionProfile);
    if (action === 'start') return hub.start(identity, body.workId, body.attemptId, true);
    assert.equal(action, 'result');
    const accepted = hub.result(identity, body.workId, body.attemptId, body.result, true);
    if (loseReceipt) {
      receipt = accepted;
      throw new Error('lost result acknowledgement');
    }
    assert.deepEqual(accepted, receipt);
    return accepted;
  };
  await assert.rejects(runOnce(request, outbox, launch, { correction, clock }), /lost result acknowledgement/);
  assert.equal(outbox.pending().length, 1);
  assert.throws(() => hub.result(identity, workId, receipt.attemptId, { status: 'verification-failed' }, true),
    { status: 409 });
  setTime(release.expiresAt);
  loseReceipt = false;
  assert.deepEqual(await runOnce(request, outbox, launch, { correction, clock }), { state: 'idle', replayed: 1 });
  assert.equal(completions, 1);
  assert.deepEqual(outbox.pending(), []);
  assert.equal(outbox.hasStart(receipt.attemptId), false);
  assert.equal(hub.inspect().tasks[0].completedAt, receipt.completedAt);
});

test('correction outcome readback is bound to the exact approved release', t => {
  const { hub, release, identity, setTime } = fixture(t);
  const workId = 'fixture-work';
  hub.approveGit(release.runner, identity.fingerprint, release.repoId);
  assert.equal(hub.readCorrectionOutcome(workId, release), null);
  hub.releaseCorrection(workId, release);
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), { status: 'pending' });
  assert.throws(() => hub.readCorrectionOutcome(workId, { ...release, headSha: 'd'.repeat(40) }), { status: 409 });
  const { attemptId } = hub.claim(identity, undefined, undefined, CORRECTION_PROFILE);
  hub.start(identity, workId, attemptId, true);
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), { status: 'running' });
  const result = { status: 'verification-failed' };
  const { completedAt } = hub.result(identity, workId, attemptId, result, true);
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), {
    status: result.status, workId, attemptId, release, receipt: { workId, runner: release.runner },
    startedAt: release.releasedAt, completedAt, result,
  });
  const expiring = { ...release, attemptId: `correction:${'e'.repeat(64)}` };
  hub.releaseCorrection('expiring-work', expiring);
  setTime(release.expiresAt);
  const expired = hub.readCorrectionOutcome('expiring-work', expiring);
  assert.deepEqual(expired, { status: 'expired-unstarted', workId: 'expiring-work',
    attemptId: hub.inspect().tasks.find(task => task.workId === 'expiring-work').attemptId,
    release: expiring, receipt: { workId: 'expiring-work', runner: release.runner } });
  setTime(release.releasedAt);
  assert.deepEqual(hub.readCorrectionOutcome('expiring-work', expiring), expired);
  assert.equal(hub.claim(identity, undefined, undefined, CORRECTION_PROFILE), null);
  setTime(identity.validTo);
  const redacted = { status: 'reconciled', workId, attemptId, release, receipt: { workId, runner: release.runner } };
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), redacted);
  hub.revoke(release.runner);
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), redacted);
  assert.deepEqual(hub.readCorrectionOutcome('expiring-work', expiring), expired);
});

test('completed correction remains redacted after revocation and database reopen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'correction-ledger-'));
  const path = join(dir, 'ledger.sqlite');
  let now = Date.now();
  const clock = () => now;
  let hub = openHub(path, clock);
  t.after(() => { hub.close(); rmSync(dir, { recursive: true, force: true }); });
  const fingerprint = Array(32).fill('AB').join(':');
  const identity = { fingerprint, validFrom: now - 1000, validTo: now + 10000 };
  const release = { runner: 'daily-runner', fingerprint, repoId: 'daily-repo', taskId: 'daily-task',
    attemptId: `correction:${'a'.repeat(64)}`, repositoryId: '1', prId: '2', number: 3,
    headSha: 'b'.repeat(40), file: 'fixture.txt', expectedBytes: 1, expectedSha256: 'c'.repeat(64),
    releasedAt: now, expiresAt: now + 5000 };
  hub.join(identity, hub.invite(release.runner).token);
  hub.approve(release.runner, fingerprint);
  hub.approveGit(release.runner, fingerprint, release.repoId);
  const workId = 'daily-work';
  const receipt = hub.releaseCorrection(workId, release);
  const { attemptId } = hub.claim(identity, undefined, undefined, CORRECTION_PROFILE);
  hub.start(identity, workId, attemptId, true);
  const result = { status: 'verified', headSha: release.headSha, changedPaths: [release.file],
    fileBytes: release.expectedBytes, fileSha256: release.expectedSha256, diffSha256: 'f'.repeat(64) };
  hub.result(identity, workId, attemptId, result, true);
  assert.deepEqual(hub.readCorrectionOutcome(workId, release).result, result);
  const next = { ...release, taskId: 'next-task', attemptId: `correction:${'e'.repeat(64)}` };
  hub.releaseCorrection('next-work', next);
  const nextClaim = hub.claim(identity, undefined, undefined, CORRECTION_PROFILE);
  hub.start(identity, 'next-work', nextClaim.attemptId, true);
  hub.result(identity, 'next-work', nextClaim.attemptId, { status: 'verification-failed' }, true);
  hub.revoke(release.runner);
  hub.close();
  now = identity.validTo;
  hub = openHub(path, clock, { existing: true });
  const redacted = { status: 'reconciled', workId, attemptId, release, receipt };
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), redacted);
  assert.throws(() => hub.readCorrectionOutcome(workId, { ...release, headSha: 'd'.repeat(40) }), { status: 409 });
  hub.close();
  const db = new DatabaseSync(path);
  const update = db.prepare('UPDATE tasks SET result = ?, completed_at = ? WHERE work_id = ?');
  for (const [stored, completed] of [[JSON.stringify({ ...result, fileSha256: 'd'.repeat(64) }), release.releasedAt],
    ['not-json-secret', release.releasedAt], [JSON.stringify(result), now + 1]]) {
    update.run(stored, completed, workId);
    hub = openHub(path, clock, { existing: true });
    assert.throws(() => hub.readCorrectionOutcome(workId, release), { status: 403, message: 'Correction is not approved' });
    hub.close();
  }
  db.close();
  hub = openHub(path, clock, { existing: true });
});

test('unissued correction expiry seals exact delivery with historical approval and no open assignment', t => {
  const { hub, release, identity, setTime } = fixture(t);
  const workId = 'unissued';
  hub.approveGit(release.runner, identity.fingerprint, release.repoId);
  assert.equal(hub.readCorrectionOutcome(workId, release), null);
  hub.dispatch(release.runner, 'active-work', sumBrief('17, 25'));
  const { attemptId } = hub.claim(identity);
  hub.revoke(release.runner);
  setTime(release.expiresAt);
  assert.equal(hub.readCorrectionOutcome(workId, release), null);
  hub.reconcile(release.runner, 'active-work', attemptId, 'not-started-confirmed', 'Fixture work resolved');
  assert.throws(() => hub.readCorrectionOutcome(workId, {
    ...release, fingerprint: Array(32).fill('CD').join(':'),
  }), { status: 403 });
  assert.throws(() => hub.readCorrectionOutcome(workId, { ...release, repoId: 'unknown-repo' }), { status: 403 });
  assert.throws(() => hub.readCorrectionOutcome(workId, { ...release, runner: 'unknown-runner' }), { status: 403 });
  const outcome = { status: 'expired-unissued', workId, release };
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), outcome);
  assert.throws(() => hub.readCorrectionOutcome('other-work', release), { status: 409 });
  assert.throws(() => hub.readCorrectionOutcome(workId, { ...release, headSha: 'd'.repeat(40) }), { status: 409 });
  assert.equal(hub.inspect().tasks.length, 1);
  setTime(release.releasedAt);
  assert.throws(() => hub.releaseCorrection(workId, release), { status: 403 });
  assert.throws(() => hub.claim(identity, undefined, undefined, CORRECTION_PROFILE), { status: 403 });
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), outcome);
  setTime(identity.validTo);
  assert.deepEqual(hub.readCorrectionOutcome(workId, release), outcome);
});

test('a revoked released correction requires a durable terminal state and exact release', t => {
  const { hub, release, identity, setTime } = fixture(t);
  const workId = 'fixture-work';
  hub.approveGit(release.runner, identity.fingerprint, release.repoId);
  const receipt = hub.releaseCorrection(workId, release);
  const { attemptId } = hub.claim(identity, undefined, undefined, CORRECTION_PROFILE);
  hub.start(identity, workId, attemptId, true);
  hub.revoke(release.runner);
  setTime(release.expiresAt);
  assert.throws(() => hub.readCorrectionOutcome(workId, release), { status: 403 });
  assert.equal(hub.readCorrectionOutcome('other-work', release), null);
  assert.throws(() => hub.result(identity, workId, attemptId, { status: 'verification-failed' }, true),
    { status: 403 });
  hub.reconcile(release.runner, workId, attemptId, 'stopped-confirmed', 'Fixture resolved the recorded start');
  assert.equal(hub.readCorrectionOutcome('other-work', release), null);
  assert.throws(() => hub.readCorrectionOutcome(workId, { ...release, expiresAt: release.expiresAt - 1 }),
    { status: 409 });
  assert.deepEqual(hub.readCorrectionOutcome(workId, release),
    { status: 'reconciled', workId, attemptId, release, receipt });
  assert.equal(hub.inspect().tasks[0].result, null);
});
