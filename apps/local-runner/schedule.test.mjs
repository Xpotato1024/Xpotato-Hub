import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { PROFILE, sumBrief } from './protocol.mjs';
import { runOnce } from './runner.mjs';
import { openOutbox } from './sqlite.mjs';
import { openHub } from './storage.mjs';

const first = '2026-12-06T00:00:00Z';
const due = Date.parse(first);
const interval = 60_000;
const brief = sumBrief('17, 25');
const durableRoot = process.env.HUB_PILOT_TEST_ROOT;
const entry = fileURLToPath(new URL('hub.mjs', import.meta.url));

function enroll(hub, runner, now = due, validTo = now + 86400_000, approve = true) {
  const identity = { fingerprint: runner, validFrom: now - 1000, validTo };
  hub.join(identity, hub.invite(runner).token);
  if (approve) hub.approve(runner, identity.fingerprint);
  return identity;
}

function setup(t, initial = due) {
  let now = initial;
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  return { hub, at: (ms) => { now = ms; } };
}

test('schedule validation, duplicate ID and disable preserve the admitted configuration', (t) => {
  const { hub, at } = setup(t, due - 1);
  enroll(hub, 'target', due - 1);
  enroll(hub, 'pending', due - 1, due + interval, false);
  for (const invalid of ['2026-02-30T00:00:00Z', '2026-12-06T00:00:60Z', '2026-12-06T00:00:00+00:00', 'tomorrow']) {
    assert.throws(() => hub.createSchedule('test', 'target', invalid, '60'), { status: 400 });
  }
  for (const invalid of ['0', '59', '60.1', '1e2', '86401']) {
    assert.throws(() => hub.createSchedule('test', 'target', first, invalid), { status: 400 });
  }
  for (const runner of ['missing', 'pending']) {
    assert.throws(() => hub.createSchedule('test', runner, first, '60'), { status: 403 });
  }
  const schedule = hub.createSchedule('test', 'target', first, '60');
  assert.deepEqual(hub.createSchedule('test', 'target', first, '60'), schedule);
  assert.throws(() => hub.createSchedule('test', 'target', first, '120'), { status: 409 });
  assert.deepEqual(hub.tickSchedules(), []);
  assert.equal(hub.disableSchedule('test').enabled, false);
  assert.equal(hub.createSchedule('test', 'target', first, '60').enabled, false);
  at(due);
  assert.deepEqual(hub.tickSchedules(), []);
  assert.deepEqual(hub.listSchedules('test').occurrences, []);
  assert.deepEqual(hub.inspect().tasks, []);
});

test('scheduled assignment stays scoped and a lost start requires confirmation', async (t) => {
  const { hub, at } = setup(t);
  const target = enroll(hub, 'target');
  const other = enroll(hub, 'other');
  const outbox = openOutbox(':memory:');
  t.after(() => outbox.close());
  const request = async (action, body) => hub[action](target, ...(action === 'claim' ? [] :
    action === 'start' ? [body.workId, body.attemptId] : [body.workId, body.attemptId, body.result]));
  hub.createSchedule('test', 'target', first, '60');
  const [occurrence] = hub.tickSchedules();
  assert.equal(occurrence.dueMs, due);
  assert.equal(occurrence.status, 'assigned');
  assert.deepEqual(hub.tickSchedules(), []);
  assert.equal(hub.claim(other), null);
  const assignment = hub.claim(target);
  assert.equal(assignment.profile, PROFILE);
  assert.equal(assignment.brief, brief);
  assert.equal(assignment.workId, occurrence.workId);
  assert.throws(() => hub.start(other, assignment.workId, assignment.attemptId), { status: 404 });
  await assert.rejects(runOnce(async (action, body) => {
    const reply = await request(action, body);
    if (action === 'start') throw new Error('start response lost');
    return reply;
  }, outbox, () => assert.fail('must wait for acknowledgement')), /start response lost/);
  at(due + interval);
  assert.equal(hub.tickSchedules()[0].status, 'skipped-busy');
  assert.throws(() => hub.start(target, assignment.workId, assignment.attemptId), { status: 409 });
  assert.equal(hub.claim(target).startedAt, due);
  assert.equal((await runOnce(request, outbox, () => assert.fail('must not relaunch'))).state, 'start-uncertain');
  hub.reconcile('target', assignment.workId, assignment.attemptId, 'not-started-confirmed', 'Fixture verified no child');
  at(due + 2 * interval);
  const [next] = hub.tickSchedules();
  assert.notEqual(next.workId, assignment.workId);
  assert.equal((await runOnce(request, outbox, async () => ({ status: 'completed', answer: 42 }))).workId, next.workId);
  at(due);
  assert.deepEqual(hub.tickSchedules(), []);
  assert.deepEqual(hub.listSchedules('test').occurrences.map(({ status }) => status), ['assigned', 'skipped-busy', 'assigned']);
});

test('a delayed start expires the scheduled attempt and preserves its claim receipt', async (t) => {
  const { hub, at } = setup(t);
  const target = enroll(hub, 'target');
  const outbox = openOutbox(':memory:');
  t.after(() => outbox.close());
  hub.createSchedule('test', 'target', first, '60');
  const [occurrence] = hub.tickSchedules();
  assert.equal(occurrence.latestStartMs, due + 30_000);
  const claimed = hub.claim(target);
  const { workId, attemptId } = claimed;
  const outcome = await runOnce(async (action) => {
    if (action === 'claim') return hub.claim(target);
    assert.equal(action, 'start');
    at(due + 30_001);
    return hub.start(target, workId, attemptId);
  }, outbox, () => assert.fail('expired attempt must never launch'));
  assert.deepEqual(outcome, { state: 'expired-unstarted', workId });
  const expected = { workId, attemptId, status: 'expired-unstarted', expiredAtMs: due + 30_001 };
  at(due);
  assert.throws(() => hub.start(target, workId, attemptId), { status: 409, receipt: expected });
  assert.equal(hub.claim(target), null);
  const [task] = hub.inspect().tasks;
  assert.deepEqual(task.receipt, claimed.receipt);
  assert.equal(task.startedAt, null);
  assert.equal(task.expiredAtMs, expected.expiredAtMs);
  assert.deepEqual(hub.listSchedules('test').occurrences, [{
    ...occurrence, status: 'expired-unstarted', expiredAtMs: expected.expiredAtMs,
  }]);
});

test('the exact latest-start is allowed, and the deadline never applies to manual work', (t) => {
  const { hub, at } = setup(t);
  const target = enroll(hub, 'target');
  const manual = enroll(hub, 'manual');
  hub.dispatch('manual', 'manual-work', brief);
  hub.createSchedule('test', 'target', first, '60');
  at(due + 30_000);
  assert.equal(hub.tickSchedules()[0].status, 'assigned');
  const { workId, attemptId } = hub.claim(target);
  assert.deepEqual(hub.start(target, workId, attemptId), { startedAt: due + 30_000 });
  at(due + interval);
  assert.equal(hub.tickSchedules()[0].status, 'skipped-busy');
  const manualTask = hub.claim(manual);
  assert.deepEqual(hub.start(manual, manualTask.workId, manualTask.attemptId), { startedAt: due + interval });
});

test('tick coalesces missed intervals, records offline and revoked cases, and has a fixed batch bound', (t) => {
  const { hub, at } = setup(t);
  const offline = enroll(hub, 'offline');
  enroll(hub, 'revoked');
  enroll(hub, 'expired', due, due + interval);
  enroll(hub, 'late');
  for (const runner of ['offline', 'revoked', 'expired', 'late']) hub.createSchedule(runner, runner, first, '60');
  hub.disableSchedule('late');
  hub.createSchedule('late-run', 'late', first, '3600');
  hub.revoke('revoked');
  assert.throws(() => hub.createSchedule('new', 'revoked', first, '60'), { status: 403 });
  at(due + 10 * interval + 30_000);
  const outcomes = Object.fromEntries(hub.tickSchedules().map((row) => [row.scheduleId, row]));
  assert.equal(outcomes['late-run'].status, 'skipped-late');
  assert.equal(outcomes.expired.status, 'skipped-runner-unavailable');
  assert.equal(outcomes.revoked.status, 'skipped-runner-unavailable');
  assert.equal(outcomes.offline.status, 'assigned');
  assert.equal(outcomes.offline.dueMs, due + 10 * interval);
  assert.equal(outcomes.offline.firstDueMs, due);
  assert.equal(outcomes.offline.earlierSkipped, 10);
  at(due + 11 * interval);
  const next = hub.tickSchedules().find(({ scheduleId }) => scheduleId === 'offline');
  assert.equal(next.status, 'assigned');
  assert.notEqual(next.workId, outcomes.offline.workId);
  assert.equal(hub.claim(offline).workId, next.workId);
  const expired = hub.listSchedules('offline').occurrences.find(({ workId }) => workId === outcomes.offline.workId);
  assert.equal(expired.status, 'expired-unstarted');
  assert.equal(expired.expiredAtMs, due + 11 * interval);
  for (let i = 0; i < 40; i++) hub.createSchedule('bound-' + i, 'offline', first, '60');
  assert.equal(hub.tickSchedules().length, 32);
  assert.equal(hub.tickSchedules().length, 8);
  assert.deepEqual(hub.tickSchedules(), []);
});

test('Hub restart applies the missed-run policy once per occurrence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'runner-schedule-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'hub.sqlite');
  let now = due - 1;
  const withHub = (operation) => {
    const hub = openHub(dbPath, () => now);
    try {
      return operation(hub);
    } finally {
      hub.close();
    }
  };

  withHub((hub) => {
    enroll(hub, 'on-time', now);
    enroll(hub, 'late', now);
    hub.createSchedule('on-time', 'on-time', first, '60');
    hub.createSchedule('late', 'late', new Date(due - 1).toISOString(), '60');
  });

  now = due + 3 * interval + 30_000;
  const latestDue = due + 3 * interval;
  assert.deepEqual(withHub(hub => hub.scheduleHistory('late')), []);
  const decisions = withHub((hub) => hub.tickSchedules());
  assert.deepEqual(
    decisions.map(({ scheduleId, firstDueMs, dueMs, earlierSkipped, status }) =>
      [scheduleId, firstDueMs, dueMs, earlierSkipped, status]),
    [
      ['late', due - 1, latestDue - 1, 3, 'skipped-late'],
      ['on-time', due, latestDue, 3, 'assigned'],
    ],
  );
  const [late, assigned] = decisions;
  assert.equal(late.workId, null);
  assert.ok(assigned.workId);

  withHub((hub) => {
    assert.deepEqual(hub.tickSchedules(), []);
    for (const occurrence of [late, assigned]) {
      const { schedule, occurrences } = hub.listSchedules(occurrence.scheduleId);
      assert.equal(schedule.nextDueMs, occurrence.dueMs + interval);
      assert.deepEqual(occurrences, [occurrence]);
      const evidence = [{ dueMs: occurrence.dueMs, status: occurrence.status, missed: {
        firstDueMs: occurrence.firstDueMs, earlierSkipped: 3,
        skippedLate: occurrence.status === 'skipped-late', decidedAtMs: now,
      } }];
      assert.deepEqual(hub.scheduleHistory(occurrence.scheduleId), evidence);
      assert.deepEqual(hub.scheduleHistory(occurrence.scheduleId), evidence);
    }
    assert.deepEqual(hub.inspect().tasks.map(({ workId }) => workId), [assigned.workId]);
  });
});

test('reopen and concurrent ticks expire a #64 assignment once and schedule one replacement', async (t) => {
  const dbPath = 'file:/runner-schedule-upgrade?vfs=memdb';
  const keeper = new DatabaseSync(dbPath);
  t.after(() => keeper.close());
  let now = due;
  const hub = openHub(dbPath, () => now);
  let target, claimed;
  try {
    target = enroll(hub, 'target');
    hub.createSchedule('test', 'target', first, '60');
    hub.tickSchedules();
    claimed = hub.claim(target);
  } finally {
    hub.close();
  }
  keeper.exec(`
    DROP INDEX one_open_task_per_runner;
    ALTER TABLE tasks DROP COLUMN expired_at_ms;
    CREATE UNIQUE INDEX one_open_task_per_runner ON tasks(runner)
      WHERE result IS NULL AND reconciliation IS NULL;
    ALTER TABLE runner_schedule_occurrences DROP COLUMN latest_start_ms;
  `);

  now = due + interval;
  const { workId, attemptId } = claimed;
  const tick = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { openHub } = require(workerData.modulePath);
    const hub = openHub(workerData.dbPath, () => workerData.now);
    try { parentPort.postMessage(hub.tickSchedules()); } finally { hub.close(); }
  `;
  const modulePath = fileURLToPath(new URL('storage.mjs', import.meta.url));
  const ticks = await Promise.allSettled(Array.from({ length: 4 }, async () => {
    const worker = new Worker(tick, { eval: true, workerData: { modulePath, dbPath, now } });
    const message = once(worker, 'message');
    const exited = once(worker, 'exit');
    const [[rows], [exitCode]] = await Promise.all([message, exited]);
    assert.equal(exitCode, 0);
    return rows;
  }));
  const assignments = ticks.flatMap((tick) => {
    assert.equal(tick.status, 'fulfilled', tick.reason?.stack);
    return tick.value;
  });
  assert.equal(assignments.length, 1);
  const [next] = assignments;
  assert.notEqual(next.workId, workId);
  assert.equal(next.status, 'assigned');
  const reopened = openHub(dbPath, () => now);
  t.after(() => reopened.close());
  assert.equal(reopened.claim(target).workId, next.workId);
  assert.throws(() => reopened.start(target, workId, attemptId), {
    status: 409, receipt: { status: 'expired-unstarted', workId, attemptId, expiredAtMs: now },
  });
  assert.deepEqual(reopened.inspect().tasks.find((task) => task.workId === workId).receipt, claimed.receipt);
  assert.equal(reopened.listSchedules('test').occurrences[1].latestStartMs, due + 30_000);
  reopened.disableSchedule('test');
  now += interval;
  assert.deepEqual(reopened.tickSchedules(), []);
  reopened.dispatch('target', 'manual-after-expiry', brief);
  assert.equal(reopened.claim(target).workId, 'manual-after-expiry');
});

test('CLI and independent concurrent SQLite connections commit one durable occurrence and task', {
  skip: !durableRoot && 'set HUB_PILOT_TEST_ROOT to a registered disposable root',
}, async () => {
  assert.ok(isAbsolute(durableRoot));
  const root = await realpath(durableRoot);
  const dir = await mkdtemp(join(root, 'runner-schedule-'));
  const dbPath = join(dir, 'hub.sqlite');
  const invoke = (...args) => spawnSync(process.execPath, [entry, dbPath, ...args], { encoding: 'utf8' });
  const manage = (...args) => {
    const proc = invoke(...args);
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout);
  };
  let hub;
  try {
    manage('init');
    const now = Date.now();
    const firstUtc = new Date(Math.floor(now / 1000) * 1000).toISOString();
    const firstMs = Date.parse(firstUtc);
    hub = openHub(dbPath);
    const target = enroll(hub, 'target', now);
    enroll(hub, 'other', now);
    hub.dispatch('other', 'legacy-fixture', brief);
    hub.close();
    hub = undefined;
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec('DROP TABLE runner_schedule_occurrences; DROP TABLE runner_schedules;');
    } finally {
      legacy.close();
    }
    manage('schedule-create', 'durable', 'target', firstUtc, '60');
    assert.equal(invoke('schedule-create', 'durable', 'target', firstUtc, '120').status, 1);
    assert.equal(manage('schedule-list').length, 1);
    assert.deepEqual(manage('schedule-list', 'durable').occurrences, []);
    const faults = new DatabaseSync(dbPath);
    try {
      faults.exec(`CREATE TRIGGER reject_occurrence BEFORE INSERT ON runner_schedule_occurrences
        BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;`);
      hub = openHub(dbPath, () => firstMs);
      assert.throws(() => hub.tickSchedules(), /synthetic write failure/);
      assert.equal(hub.listSchedules('durable').schedule.nextDueMs, firstMs);
      assert.deepEqual(hub.listSchedules('durable').occurrences, []);
      assert.deepEqual(hub.inspect().tasks.map(({ workId }) => workId), ['legacy-fixture']);
      hub.close();
      hub = undefined;
      faults.exec('DROP TRIGGER reject_occurrence;');
    } finally {
      faults.close();
    }
    const moduleUrl = new URL('storage.mjs', import.meta.url).href;
    const tick = `const hub = (await import(${JSON.stringify(moduleUrl)})).openHub(process.argv[1], () => Number(process.argv[2]));
      try { console.log(JSON.stringify(hub.tickSchedules())); } finally { hub.close(); }`;
    const exec = promisify(execFile);
    const concurrentTicks = async (ms) => {
      const children = await Promise.allSettled([1, 2, 3, 4].map(() => exec(process.execPath, [
        '--input-type=module', '-e', tick, dbPath, String(ms),
      ])));
      const outcomes = children.flatMap((child) => {
        assert.equal(child.status, 'fulfilled', child.reason?.message);
        return JSON.parse(child.value.stdout);
      });
      assert.equal(outcomes.length, 1);
      return outcomes[0];
    };
    const occurrence = await concurrentTicks(firstMs);
    hub = openHub(dbPath, () => now);
    const saved = manage('schedule-list', 'durable');
    assert.deepEqual(saved.occurrences, [occurrence]);
    assert.equal(saved.schedule.nextDueMs, firstMs + interval);
    assert.equal(hub.inspect().tasks.length, 2);
    const prior = hub.claim(target);
    assert.equal(prior.workId, occurrence.workId);
    hub.close();
    hub = undefined;

    const nextDue = firstMs + interval;
    const next = await concurrentTicks(nextDue);
    assert.equal(next.status, 'assigned');
    assert.notEqual(next.workId, prior.workId);
    hub = openHub(dbPath, () => nextDue);
    assert.equal(hub.claim(target).workId, next.workId);
    assert.throws(() => hub.start(target, prior.workId, prior.attemptId), { status: 409, receipt: {
      status: 'expired-unstarted', workId: prior.workId, attemptId: prior.attemptId, expiredAtMs: nextDue,
    } });
    assert.deepEqual(hub.inspect().tasks.find(({ workId }) => workId === prior.workId).receipt, prior.receipt);
    assert.equal(manage('schedule-disable', 'durable').enabled, false);
    assert.deepEqual(manage('schedule-list', 'durable').occurrences, [
      next, { ...occurrence, status: 'expired-unstarted', expiredAtMs: nextDue },
    ]);
  } finally {
    hub?.close();
    const owned = await realpath(dir);
    assert.equal(owned, dir);
    assert.equal(dirname(owned), root);
    await rm(owned, { recursive: true });
  }
});

test('read model separates the due cursor, pending dispatch and persisted claim without ticking', (t) => {
  const { hub, at } = setup(t, due - 1);
  const identity = enroll(hub, 'target', due - 1);
  hub.createSchedule('test', 'target', first, '60');
  const view = () => hub.scheduleOverview().schedules[0];
  assert.equal(view().nextOccurrenceState, 'scheduled');
  at(due);
  assert.equal(view().nextOccurrenceState, 'due');
  assert.equal(view().latestOccurrence, null);
  assert.deepEqual(hub.inspect().tasks, []);
  const [{ workId }] = hub.tickSchedules();
  assert.equal(view().nextOccurrenceState, 'scheduled');
  assert.deepEqual(view().latestOccurrence, { dueMs: due, workId, status: 'assigned', dispatchState: 'pending-dispatch' });
  assert.equal(hub.claim(identity).workId, workId);
  assert.deepEqual(view().latestOccurrence, { dueMs: due, workId, status: 'assigned', dispatchState: 'dispatched' });
  assert.equal(hub.inspect().tasks[0].startedAt, null);
  hub.disableSchedule('test');
  assert.equal(view().nextOccurrenceState, 'disabled');
  assert.equal(view().latestOccurrence.dispatchState, 'dispatched');
});
