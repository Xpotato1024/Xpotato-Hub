import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerObservationReceiver } from './worker-observation-receiver.mjs';

const launch = { taskId:'task-id', attemptId:'attempt-id', runId:'run-id', fence:2,
  reportedModel:'approved-model', reportedHost:'approved-host' };
const keys = { taskId: launch.taskId, attemptId:launch.attemptId, runId:launch.runId, fence:launch.fence };
const event = (kind, seq, overrides = {}) => ({ ...keys, kind, seq, ...overrides });
const first = Object.freeze({});
const second = Object.freeze({});

function fixture() {
  let now = 0, authorized = first;
  const receiver = createWorkerObservationReceiver(launch, {
    staleAfterMs: 30, challengeTtlMs: 10, now: () => now,
    authorizeConnection(connection, binding) {
      assert.deepEqual(binding,keys);
      return connection === authorized;
    },
  });
  return { ...receiver, setTime(value) { now = value; }, setConnection(value) { authorized = value; } };
}

test('bounded Hub challenge: delayed next sequence cannot revive stale, fresh challenge does', () => {
  const hub = fixture();
  assert(hub.bindConnection(first));
  const begin = hub.issueChallenge(first);
  assert.equal(hub.receive(first, begin, event('spawned',1)).observedAtMs,0);
  const expired = hub.issueChallenge(first);
  hub.setTime(30);
  assert.equal(hub.receive(first, expired, event('heartbeat',2)),null);
  assert.equal(hub.read().status,'stale');
  const fresh = hub.issueChallenge(first);
  assert.equal(hub.receive(first, fresh, event('heartbeat',2)).observedAtMs,30);
  assert.equal(hub.receive(first, fresh, event('heartbeat',3)),null);
  assert.equal(hub.read().receipt.seq,2);
});

test('reconnect, rotated challenge, stale lease and wrong fence stay denied', () => {
  const hub = fixture();
  assert(hub.bindConnection(first));
  const begin = hub.issueChallenge(first);
  hub.receive(first,begin,event('spawned',1));
  const oldConnection = hub.issueChallenge(first);
  hub.setConnection(second);
  assert(hub.bindConnection(second));
  assert.equal(hub.issueChallenge(first),null);
  assert.equal(hub.receive(first,oldConnection,event('heartbeat',2)),null);
  assert.equal(hub.receive(second,oldConnection,event('heartbeat',2)),null);
  const oldGrant = hub.issueChallenge(second);
  const fresh = hub.issueChallenge(second);
  assert.equal(hub.receive(second,oldGrant,event('heartbeat',2)),null);
  assert.equal(hub.receive(second,fresh,event('heartbeat',2,{fence:4})),null);
  hub.setConnection(null);
  assert.equal(hub.receive(second,fresh,event('heartbeat',2)),null);
  assert(!hub.bindConnection({}));
  assert.equal(hub.read().receipt.seq,1);
});

test('worker timestamps do not set freshness, terminal finish cannot reopen', () => {
  const hub = fixture();
  assert(hub.bindConnection(first));
  hub.receive(first,hub.issueChallenge(first),event('spawned',1));
  hub.setTime(15);
  const receipt = hub.receive(first,hub.issueChallenge(first),event('finished',2,{observedAtMs:9999}));
  assert.equal(receipt.observedAtMs,15);
  assert.equal(hub.issueChallenge(first),null);
  assert.equal(hub.read().status,'finished');
});

test('exact deadline and clock regression fail closed', () => {
  const hub = fixture();
  assert(hub.bindConnection(first));
  hub.setTime(3);
  const deadline = hub.issueChallenge(first);
  hub.setTime(13);
  assert.equal(hub.receive(first,deadline,event('spawned',1)),null);
  hub.setTime(12);
  assert.equal(hub.issueChallenge(first),null);
  assert.equal(hub.read().status,'pending');
});
