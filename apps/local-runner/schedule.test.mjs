import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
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
  assert.equal(hub.tickSchedules().find(({ scheduleId }) => scheduleId === 'offline').status, 'skipped-busy');
  assert.equal(hub.claim(offline).workId, outcomes.offline.workId);
  for (let i = 0; i < 40; i++) hub.createSchedule('bound-' + i, 'offline', first, '60');
  assert.equal(hub.tickSchedules().length, 32);
  assert.equal(hub.tickSchedules().length, 8);
  assert.deepEqual(hub.tickSchedules(), []);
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
    const children = await Promise.allSettled([1, 2, 3, 4].map(() => exec(process.execPath, [
      '--input-type=module', '-e', tick, dbPath, String(firstMs),
    ])));
    const outcomes = children.map((child) => {
      assert.equal(child.status, 'fulfilled', child.reason?.message);
      return JSON.parse(child.value.stdout);
    });
    const [occurrence] = outcomes.flat();
    assert.equal(outcomes.flat().length, 1);
    hub = openHub(dbPath);
    const saved = manage('schedule-list', 'durable');
    assert.deepEqual(saved.occurrences, [occurrence]);
    assert.equal(saved.schedule.nextDueMs, firstMs + interval);
    assert.equal(hub.inspect().tasks.length, 2);
    assert.equal(manage('schedule-disable', 'durable').enabled, false);
    assert.equal(hub.claim(target).workId, occurrence.workId);
    assert.deepEqual(manage('schedule-list', 'durable').occurrences, [occurrence]);
  } finally {
    hub?.close();
    const owned = await realpath(dir);
    assert.equal(owned, dir);
    assert.equal(dirname(owned), root);
    await rm(owned, { recursive: true });
  }
});
