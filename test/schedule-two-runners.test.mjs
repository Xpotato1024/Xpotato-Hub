import assert from 'node:assert/strict';
import test from 'node:test';
import { hostMemoryTask } from '../apps/local-runner/host-memory-task.mjs';
import { openHub } from '../apps/local-runner/storage.mjs';

const firstUtc = '2026-12-07T06:00:00Z';
const due = Date.parse(firstUtc);
const scheduleId = 'fixed-memory';
const { kind, planRevision, wireProfile } = hostMemoryTask;
const plan = { kind, planRevision };

function setup(t, initial = due - 1) {
  let now = initial;
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());

  const runners = ['AB', 'CD'].map((byte, index) => {
    const identity = {
      fingerprint: Array(32).fill(byte).join(':'),
      validFrom: initial - 1000,
      validTo: due + 3600_000,
    };
    const name = `fixture-runner-${index + 1}`;
    hub.join(identity, hub.invite(name).token);
    hub.approve(name, identity.fingerprint);
    hub.setHostMemoryCapability(identity);
    return { name, identity };
  });

  return {
    hub,
    runners,
    at(ms) { now = ms; },
    claimMemory: ({ identity }) => hub.claim(identity, undefined, undefined, undefined, wireProfile),
  };
}

for (const selectedIndex of [0, 1]) {
  test(`fixed-memory schedule assigns only to explicitly selected Runner ${selectedIndex + 1}`, (t) => {
    const { hub, runners, at, claimMemory } = setup(t);
    const selected = runners[selectedIndex];
    const other = runners[1 - selectedIndex];
    const schedule = hub.createSchedule(scheduleId, selected.name, firstUtc, '60', plan);
    assert.equal(schedule.runner, selected.name);
    assert.deepEqual(hub.scheduleOverview().hostMemoryRunners, runners.map(({ name }) => name));

    assert.deepEqual(hub.tickSchedules(), []);
    assert.equal(claimMemory(selected), null);
    assert.equal(claimMemory(other), null);
    assert.deepEqual(hub.scheduleHistory(scheduleId), []);

    at(due);
    const occurrences = hub.tickSchedules();
    assert.equal(occurrences.length, 1);
    const [occurrence] = occurrences;
    assert.equal(occurrence.dueMs, due);
    assert.equal(occurrence.status, 'assigned');
    assert.equal(claimMemory(other), null);
    const assignment = claimMemory(selected);
    assert.equal(assignment.workId, occurrence.workId);
    assert.equal(assignment.profile, wireProfile);
    assert.deepEqual(hub.tickSchedules(), []);

    const { workId, attemptId } = assignment;
    assert.deepEqual(hub.start(selected.identity, workId, attemptId), { startedAt: due });
    const result = { status: 'completed', totalBytes: 4096, freeBytes: 1024, collectedAtMs: due };
    assert.deepEqual(hub.result(selected.identity, workId, attemptId, result), { workId, attemptId, completedAt: due });
    assert.deepEqual(hub.tickSchedules(), []);
    assert.equal(claimMemory(other), null);
    assert.deepEqual(hub.scheduleHistory(scheduleId), [
      { dueMs: due, status: 'result-recorded' },
    ]);
    assert.deepEqual(hub.scheduleOverview().schedules[0].lastResult, {
      dueMs: due, workId, completedAt: due, result,
    });
    assert.equal(hub.inspect().tasks.length, 1);
  });
}

test('fixed-memory schedule skips the occurrence when the selected Runner opt-in expires', (t) => {
  const { hub, runners, at, claimMemory } = setup(t, due - 300_000);
  const [selected, other] = runners;
  hub.createSchedule(scheduleId, selected.name, firstUtc, '60', plan);

  at(due - 1);
  hub.setHostMemoryCapability(other.identity);
  assert.deepEqual(hub.scheduleOverview().hostMemoryRunners, [selected.name, other.name]);
  assert.deepEqual(hub.tickSchedules(), []);

  at(due);
  assert.deepEqual(hub.scheduleOverview().hostMemoryRunners, [other.name]);
  const occurrences = hub.tickSchedules();
  assert.equal(occurrences.length, 1);
  const [occurrence] = occurrences;
  assert.equal(occurrence.dueMs, due);
  assert.equal(occurrence.status, 'skipped-runner-unavailable');
  assert.equal(claimMemory(selected), null);
  assert.equal(claimMemory(other), null);
  assert.deepEqual(hub.tickSchedules(), []);
  assert.deepEqual(hub.scheduleHistory(scheduleId), [
    { dueMs: due, status: 'skipped-runner-unavailable' },
  ]);
  assert.deepEqual(hub.inspect().tasks, []);
});
