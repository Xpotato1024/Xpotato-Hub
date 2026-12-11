import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createObservationChannel } from '../../local-runner/observation-transport.mjs';
import { createRegisteredRunnerObservation } from './registered-runner-observation.mjs';

test('new authorized heartbeat cannot zero the previously verified endpoint during aggregation', async () => {
  const makeBinding = id => ({ taskId:`task-${id}`, attemptId:`attempt-${id}`, runId:`run-${id}`, fence:1 });
  const a = makeBinding('a'), b = makeBinding('b');
  const one = { runnerId:'fixture-a' }, two = { runnerId:'fixture-b' };
  let clock = 10, onRead, revoked = false;
  const controller = { withRunningObservation(peer, binding, callback) {
    if (peer.runnerId === one.runnerId && revoked) throw new Error('revoked');
    if (peer.runnerId === two.runnerId && onRead) {
      const next = onRead;
      onRead = null;
      next();
    }
    return callback({ workId:binding.runId, expiresAtMs:1000, runnerId:peer.runnerId });
  } };
  const observation = createRegisteredRunnerObservation(controller, { staleAfterMs:60000, challengeTtlMs:10000 }, () => clock);
  const send = createObservationChannel(observation.withReceiver);
  const socketA = new EventEmitter(), socketB = new EventEmitter();
  const post = (peer, socket, binding, kind, seq) => {
    const challenge = send(peer, socket, { action:'challenge', ...binding });
    assert.deepEqual(send(peer, socket, { action:'receipt', ...binding, ...challenge, kind, seq }), { accepted:true });
  };
  post(one, socketA, a, 'spawned', 1);
  post(two, socketB, b, 'spawned', 1);
  onRead = () => { clock = 11; post(one, socketA, a, 'heartbeat', 2); };

  const first = await observation.readEndpointObservationCounts([one.runnerId, two.runnerId]);
  assert.deepEqual(first.get(one.runnerId), { activeObservedGitJobs:1, lastGitObservationAtMs:11 });
  assert.deepEqual(first.get(two.runnerId), { activeObservedGitJobs:1, lastGitObservationAtMs:10 });
  assert.deepEqual(await observation.readEndpointObservationCounts([one.runnerId, two.runnerId]), first);

  onRead = () => { socketA.destroyed = true; };
  const closed = await observation.readEndpointObservationCounts([one.runnerId, two.runnerId]);
  assert.deepEqual(closed.get(one.runnerId), { activeObservedGitJobs:0, lastGitObservationAtMs:11 });
  assert.equal((await observation.readWorkerObservation(a.taskId,a.runId,a.fence)).status, 'stale');
  assert.equal((await observation.readWorkerObservation(b.taskId,b.runId,b.fence)).status, 'fresh');

  revoked = true;
  assert.equal((await observation.readEndpointObservationCounts([one.runnerId, two.runnerId])).has(one.runnerId), false);
  for (const socket of [socketA, socketB]) socket.emit('close');
});
