import assert from 'node:assert/strict';
import test from 'node:test';
import { correctionBinding, decideCorrectionRevision } from './correction-revision.mjs';

const headSha = 'a'.repeat(40);
const scope = { taskId: 'test-task', repositoryId: '100', prId: '200', number: 7, headSha };
const attempt = { taskId: scope.taskId, attemptId: 'correction:fixture' };
const assigned = correctionBinding(scope, attempt);
const event = {
  assigned, current: { ...assigned }, unresolved: [],
  measurement: { binding: { ...assigned }, status: 'matched', headSha, dirty: false },
};

test('exact revision requires task, attempt, repository ID, PR ID and number, and reviewed HEAD', () => {
  assert.deepEqual(assigned, { ...scope, attemptId: attempt.attemptId });
  assert.equal(correctionBinding(scope, { ...attempt, taskId: 'other' }), null);
  assert.equal(correctionBinding({ ...scope, repositoryId: 100 }, attempt), null);
  assert.equal(correctionBinding({ ...scope, headSha: 'a'.repeat(7) }, attempt), null);
  assert.equal(decideCorrectionRevision({ ...event, assigned: {}, current: {} }), 'stale');
  assert.equal(decideCorrectionRevision(event), 'ready');
  for (const key of Object.keys(assigned)) {
    assert.equal(decideCorrectionRevision({ ...event, current: { ...assigned, [key]: 'other' } }), 'stale', key);
    const measurement = { ...event.measurement, binding: { ...assigned, [key]: 'other' } };
    assert.equal(decideCorrectionRevision({ ...event, measurement }), 'stale', key);
  }
});

test('dirty, wrong or unavailable checkout evidence cannot authorize an edit', () => {
  for (const patch of [{ dirty: true }, { headSha: 'b'.repeat(40) }, { status: 'error' }]) {
    assert.equal(decideCorrectionRevision({ ...event, measurement: { ...event.measurement, ...patch } }), 'stale');
  }
  assert.equal(decideCorrectionRevision({ ...event, measurement: null }), 'waiting');
});

test('unresolved input waits and duplicate reservations never become ready', () => {
  for (const unresolved of [undefined, ['Which sentence?']]) {
    assert.equal(decideCorrectionRevision({ ...event, unresolved }), 'waiting');
  }
  assert.equal(decideCorrectionRevision({ ...event, reserved: true }), 'duplicate');
  assert.equal(decideCorrectionRevision({ ...event, reserved: true, current: null }), 'stale');
});
