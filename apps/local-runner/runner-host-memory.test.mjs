import assert from 'node:assert/strict';
import test from 'node:test';
import { hostMemoryTask, isHostMemoryResult } from './host-memory-task.mjs';
import { SCOPE } from './protocol.mjs';
import { runOnce } from './runner.mjs';
import { openOutbox } from './sqlite.mjs';

const assignment = {
  workId: 'scheduled-host-memory',
  attemptId: 'host-memory-attempt',
  profile: hostMemoryTask.wireProfile,
  scope: SCOPE,
  receipt: { status: 'claimed', requestId: 'host-memory-attempt', expectedRevision: 0, revision: 1 },
  startedAt: null,
  brief: hostMemoryTask.wireProfile,
};

test('the opted-in Runner returns an acknowledged host-memory result without launching Codex', async (t) => {
  const outbox = openOutbox(':memory:');
  t.after(() => outbox.close());
  const { workId, attemptId } = assignment;
  const actions = [];
  let envelope;
  const request = async (action, body) => {
    actions.push(action);
    if (action === 'claim') {
      assert.deepEqual(body, { hostMemoryProfile: hostMemoryTask.wireProfile });
      return assignment;
    }
    if (action === 'start') {
      assert.deepEqual(body, { workId, attemptId });
      assert.equal(outbox.hasStart(attemptId), true);
      return { startedAt: 1 };
    }
    assert.equal(action, 'result');
    assert.equal(isHostMemoryResult(body.result), true);
    assert.notDeepEqual(body.result, { status: 'worker-failed' });
    assert.deepEqual(outbox.pending(), [body]);
    envelope = body;
    return { workId, attemptId, completedAt: 2 };
  };
  const outcome = await runOnce(request, outbox, () => assert.fail('must not launch Codex'), {
    hostMemoryEnabled: true,
    beforeCodexStart: () => assert.fail('must not run Codex preflight'),
  });
  assert.deepEqual(actions, ['claim', 'start', 'result']);
  assert.deepEqual(outcome, { state: 'returned', workId, result: envelope.result });
  assert.deepEqual(outbox.pending(), []);
});

for (const [name, enabled, task] of [
  ['omitted opt-in', undefined, assignment],
  ['false opt-in', false, assignment],
  ['mismatched scope', true, { ...assignment, scope: { ...SCOPE, repoId: 'other' } }],
  ['mismatched brief', true, { ...assignment, brief: `${assignment.brief}\n` }],
]) {
  test(`the Runner rejects a host-memory assignment before start with ${name}`, async (t) => {
    const outbox = openOutbox(':memory:');
    t.after(() => outbox.close());
    const request = async (action, body) => {
      assert.equal(action, 'claim');
      assert.deepEqual(body, enabled ? { hostMemoryProfile: hostMemoryTask.wireProfile } : undefined);
      return task;
    };
    const options = enabled === undefined ? undefined : { hostMemoryEnabled: enabled };
    await assert.rejects(runOnce(request, outbox, () => assert.fail('must not launch Codex'), options),
      { status: 400 });
    assert.equal(outbox.hasStart(task.attemptId), false);
    assert.deepEqual(outbox.pending(), []);
  });
}
