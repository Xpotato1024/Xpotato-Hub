import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerObservation } from './worker-observation.mjs';

const launch = Object.freeze({
  taskId: 'task-1',
  attemptId: 'attempt-1',
  runId: 'run-1',
  fence: 7,
  reportedModel: 'launcher-model',
  reportedHost: 'launcher-host',
});
const { taskId, attemptId, runId, fence } = launch;

function event(kind, seq, overrides) {
  return { taskId, attemptId, runId, fence, kind, seq, ...overrides };
}

function fixture(metadata = launch) {
  let time = 100;
  return {
    ...createWorkerObservation(metadata, { staleAfterMs: 10, now: () => time }),
    setTime(value) { time = value; },
  };
}

test('stamps receipts from the launch snapshot and executor clock', () => {
  const metadata = { ...launch };
  const { observe, read } = fixture(metadata);
  metadata.reportedModel = 'changed-model';
  metadata.reportedHost = 'changed-host';
  metadata.runId = 'changed-run';
  const input = event('spawned', 1, {
    reportedModel: 'worker-model',
    reportedHost: 'worker-host',
    observedAtMs: 9999,
    extra: 'worker-data',
  });
  const receipt = observe(input);
  input.seq = 99;
  assert.deepEqual(receipt, { ...launch, kind: 'spawned', seq: 1, observedAtMs: 100 });
  assert.throws(() => { receipt.reportedHost = 'changed-host'; }, TypeError);
  assert.deepEqual(read(), { status: 'spawned', receipt });
});

test('requires an exact task, attempt, run and fence on every event', () => {
  const { observe, read } = fixture();
  const mismatches = [
    { taskId: 'Task-1' },
    { attemptId: 'attempt-0' },
    { runId: 'run-0' },
    { fence: 6 },
    { fence: '7' },
    { fence: undefined },
  ];
  for (const mismatch of mismatches) {
    assert.equal(observe(event('spawned', 1, mismatch)), null);
  }
  assert.deepEqual(read(), { status: 'pending', receipt: null });
  const receipt = observe(event('spawned', 1));
  for (const mismatch of mismatches) {
    assert.equal(observe(event('finished', 2, mismatch)), null);
  }
  assert.deepEqual(read(), { status: 'spawned', receipt });
});

test('requires spawn first and advances only for valid increasing sequences', () => {
  const { observe, read } = fixture();
  for (const kind of ['heartbeat', 'blocked', 'finished']) {
    assert.equal(observe(event(kind, 1)), null);
  }
  assert.equal(observe(null), null);
  assert.equal(observe(event('spawned', 1)).seq, 1);
  assert.equal(observe(event('spawned', 2)), null);
  assert.equal(observe(event('unknown', 2)), null);
  for (const seq of [undefined, '2', NaN, Infinity, 0, -1, 1, 1.5, 2 ** 53]) {
    assert.equal(observe(event('heartbeat', seq)), null);
  }
  const blocked = observe(event('blocked', 4));
  assert.equal(observe(event('heartbeat', 3)), null);
  assert.equal(observe(event('blocked', 4)), null);
  assert.deepEqual(read(), { status: 'blocked', receipt: blocked });
  const heartbeat = observe(event('heartbeat', 5));
  assert.deepEqual(read(), { status: 'heartbeat', receipt: heartbeat });
});

test('stale is derived from elapsed executor time and valid activity restores freshness', () => {
  const { observe, read, setTime } = fixture();
  const spawned = observe(event('spawned', 1));
  setTime(109);
  assert.equal(read().status, 'spawned');
  setTime(110);
  assert.equal(observe(event('heartbeat', 1)), null);
  assert.equal(observe(event('heartbeat', 2, { fence: 6 })), null);
  assert.deepEqual(read(), { status: 'stale', receipt: spawned });
  const blocked = observe(event('blocked', 2));
  assert.equal(blocked.observedAtMs, 110);
  assert.deepEqual(read(), { status: 'blocked', receipt: blocked });
  setTime(120);
  assert.deepEqual(read(), { status: 'stale', receipt: blocked });
});

test('a stale launch can finish and finished stays terminal', () => {
  const { observe, read, setTime } = fixture();
  observe(event('spawned', 1));
  setTime(120);
  assert.equal(read().status, 'stale');
  const finished = observe(event('finished', 2));
  setTime(1000);
  for (const kind of ['spawned', 'heartbeat', 'blocked', 'finished']) {
    assert.equal(observe(event(kind, 3)), null);
  }
  assert.deepEqual(read(), { status: 'finished', receipt: finished });
});

test('rejects missing trusted metadata and preserves the receipt on a failed clock read', () => {
  for (const key of Object.keys(launch)) {
    assert.throws(() => fixture({ ...launch, [key]: undefined }), TypeError);
  }
  assert.throws(() => createWorkerObservation(launch, { staleAfterMs: 0 }), TypeError);
  const { observe, read, setTime } = fixture();
  observe(event('spawned', 1));
  setTime(110);
  assert.equal(read().status, 'stale');
  setTime(109);
  assert.throws(() => observe(event('heartbeat', 2)), RangeError);
  setTime(110);
  assert.equal(observe(event('heartbeat', 2)).seq, 2);
});
