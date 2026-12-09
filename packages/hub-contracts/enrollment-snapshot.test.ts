import assert from 'node:assert/strict';
import test from 'node:test';
import { projectEnrollmentSnapshot } from './enrollment-snapshot.ts';

const identity = { runnerId: 'fixture-runner', fingerprint: 'fixture-peer' };
const exactTarget = { ...identity, targetBinding: 'fixture-target' };
const record = {
  ...exactTarget,
  state: 'active' as const,
  certificateExpiresAt: 300,
  invitationExpiresAt: 200,
};

test('enrollment state uses the pending invitation deadline and the stored certificate deadline', () => {
  const pending = { ...record, state: 'pending' as const, targetBinding: null };
  assert.deepEqual(projectEnrollmentSnapshot(pending, identity, 199),
    { schemaVersion: 1, state: 'pending', loginReady: false });
  assert.equal(projectEnrollmentSnapshot(pending, identity, 200)?.state, 'expired');
  assert.equal(projectEnrollmentSnapshot({ ...pending, certificateExpiresAt: 150 }, identity, 150)?.state, 'expired');
  assert.deepEqual(projectEnrollmentSnapshot(record, exactTarget, 299),
    { schemaVersion: 1, state: 'active', loginReady: false });
  assert.equal(projectEnrollmentSnapshot(record, exactTarget, 300)?.state, 'expired');
  assert.equal(projectEnrollmentSnapshot({ ...record, state: 'revoked' }, exactTarget, undefined)?.state, 'revoked');
  assert.equal(projectEnrollmentSnapshot(record, exactTarget, Number.NaN), null);
});

test('enrollment projection rejects false matches and never grants login readiness', () => {
  const { targetBinding, ...legacy } = record;
  assert.deepEqual(projectEnrollmentSnapshot(legacy, identity, 100),
    { schemaVersion: 1, state: 'active', loginReady: false });
  assert.equal(projectEnrollmentSnapshot(legacy, exactTarget, 100), null);
  for (const mismatch of [
    { runnerId: 'other-runner' },
    { fingerprint: 'other-peer' },
    { targetBinding: targetBinding + '-other' },
  ]) assert.equal(projectEnrollmentSnapshot(record, { ...exactTarget, ...mismatch }, 100), null);
});
