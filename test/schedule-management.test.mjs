import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from '../apps/local-hub/server.mjs';
import { manageSchedules } from '../apps/local-hub/schedule-management.mjs';
import { createView } from '../apps/local-hub/tailnet-view.mjs';
import { hostMemoryTask } from '../apps/local-runner/host-memory-task.mjs';
import { PROFILE, sumBrief } from '../apps/local-runner/protocol.mjs';
import { runOnce } from '../apps/local-runner/runner.mjs';
import { SCHEDULE_GRACE_MS } from '../apps/local-runner/schedule.mjs';
import { openOutbox } from '../apps/local-runner/sqlite.mjs';
import { openHub } from '../apps/local-runner/storage.mjs';

const api = '/api/local/schedules';
const page = '/management/schedules';

async function listen(t, options) {
  const viewer = createServer(undefined, options);
  const [read] = viewer.listeners('request');
  // Preserve schedule-domain write coverage in this synthetic HTTP harness,
  // never via a product viewer toggle.
  const server = http.createServer(async (req,res) => {
    if (options?.readOnlyData !== undefined || !['POST','PATCH'].includes(req.method) ||
        req.url.split('?',1)[0] !== api) return read(req,res);
    const reply=(code,body)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(body));};
    if (req.url!==api) return reply(404,{error:'not found'});
    try { return reply(200,await manageSchedules(req,options?.runnerScheduleDbPath,options?.runnerSnapshotPath)); }
    catch(error){ return reply(error.status || 400,{error:error.message}); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function command(origin, method, body) {
  return { method, headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

test('localhost schedule management persists through the Runner assignment and result lifecycle', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'hub-schedule-management-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const db = join(temp, 'runner ledger.sqlite');
  const due = Math.ceil(Date.now() / 1000) * 1000 + 60_000;
  let now = due;
  t.mock.method(Date, 'now', () => now);
  const hub = openHub(db, () => now);
  const outbox = openOutbox(':memory:');
  try {
    function enroll(runner, validTo, approve, fingerprint = 'fixture-' + runner) {
      const identity = { fingerprint, validFrom: due - 120_000, validTo };
      hub.join(identity, hub.invite(runner).token);
      if (approve) hub.approve(runner, identity.fingerprint);
      return identity;
    }
    // Enroll the already-expired-at-request-time Runner with a prior clock.
    now = due - 120_000;
    enroll('expired', due - 90_000, true);
    now = due;
    enroll('pending', due + 3600_000, false);
    enroll('revoked', due + 3600_000, true);
    hub.revoke('revoked');
    const identity = enroll('approved', due + 3600_000, true);
    const origin = await listen(t, { runnerScheduleDbPath: db });
    const endpoint = origin + api;
    const request = (method, body) => fetch(endpoint, command(origin, method, body));
    const overview = async () => {
      const response = await fetch(endpoint);
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.match(await (await fetch(origin + '/management')).text(), /href="\/management\/schedules"/);
    assert.match(await (await fetch(origin + page)).text(), /id="schedule-create"/);
    assert.match(await (await fetch(origin + page + '.mjs')).text(), /\/api\/local\/schedules/);
    assert.deepEqual(await overview(), { status: 'ready', profile: PROFILE, runners: ['approved'], schedules: [] });
    const args = { scheduleId: 'fixed-sum', runner: 'approved', firstUtc: new Date(due).toISOString(), intervalSeconds: '60' };
    const historyUrl = endpoint + '?scheduleId=fixed-sum';
    const history = async (url = historyUrl) => {
      const response = await fetch(url, { headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.equal((await fetch(historyUrl)).status, 404);
    assert.equal((await fetch(historyUrl, { headers: { Origin: 'http://outside.test' } })).status, 403);
    assert.equal((await fetch(historyUrl, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    for (const query of [
      '?scheduleId=', '?scheduleId=fixed-sum&scheduleId=fixed-sum',
      '?scheduleId=fixed-sum&limit=1', '?scheduleId=%66ixed-sum', '?runner=approved',
    ]) {
      assert.equal((await fetch(endpoint + query)).status, 404, query);
    }
    assert.equal((await fetch(historyUrl, command(origin, 'POST', args))).status, 404);
    assert.equal((await fetch(historyUrl, command(origin, 'PATCH', { scheduleId: args.scheduleId }))).status, 404);

    assert.equal((await fetch(endpoint, command('http://outside.test', 'POST', args))).status, 403);
    const missingOrigin = command(origin, 'POST', args);
    delete missingOrigin.headers.Origin;
    assert.equal((await fetch(endpoint, missingOrigin)).status, 403);
    const crossSite = command(origin, 'POST', args);
    crossSite.headers['Sec-Fetch-Site'] = 'cross-site';
    assert.equal((await fetch(endpoint, crossSite)).status, 403);
    assert.equal((await fetch(endpoint, { headers: { Origin: 'http://outside.test' } })).status, 403);
    assert.equal((await fetch(endpoint + '?db=other', command(origin, 'POST', args))).status, 404);
    assert.equal((await request('POST', { ...args, profile: 'custom', command: 'example', credential: 'fake' })).status, 400);
    assert.equal((await request('POST', { ...args, intervalSeconds: '59' })).status, 400);
    assert.equal((await request('POST', { ...args, scheduleId: 'a'.repeat(2050) })).status, 413);
    const hostMemoryPlan = { taskKind: hostMemoryTask.kind, planRevision: hostMemoryTask.planRevision };
    assert.equal((await request('POST', { ...args, taskKind: hostMemoryPlan.taskKind })).status, 400);
    assert.equal((await request('POST', { ...args, planRevision: hostMemoryPlan.planRevision })).status, 400);
    assert.equal((await request('POST', {
      ...args, planKind: hostMemoryPlan.taskKind, planRevision: hostMemoryPlan.planRevision,
    })).status, 400);
    assert.equal((await request('POST', { ...args, ...hostMemoryPlan })).status, 403);
    for (const rejected of ['unknown', 'pending', 'revoked', 'expired']) {
      assert.equal((await request('POST', { ...args, runner: rejected })).status, 403);
    }
    assert.deepEqual(hub.listSchedules(), []);
    const created = await request('POST', args);
    assert.equal(created.status, 200);
    const schedule = await created.json();
    assert.deepEqual(await (await request('POST', args)).json(), schedule);
    assert.equal((await request('POST', { ...args, intervalSeconds: '120' })).status, 409);
    assert.deepEqual(hub.listSchedules(), [schedule]);
    assert.deepEqual((await overview()).schedules, [{
      scheduleId: args.scheduleId, runner: args.runner, intervalMs: 60_000, enabled: true, nextDueMs: due,
      nextOccurrenceState: 'due', latestOccurrence: null, lastResult: null,
    }]);
    assert.deepEqual(await history(), { status: 'ready', occurrences: [] });

    const [first] = hub.tickSchedules();
    assert.equal((await overview()).schedules[0].latestOccurrence.status, 'assigned');
    assert.equal((await overview()).schedules[0].latestOccurrence.dispatchState, 'pending-dispatch');
    assert.equal((await overview()).schedules[0].nextOccurrenceState, 'scheduled');
    assert.deepEqual((await history()).occurrences, [{ dueMs: due, status: 'assigned' }]);
    const send = async (action, body) => {
      if (action === 'claim') return hub.claim(identity);
      if (action === 'start') return hub.start(identity, body.workId, body.attemptId);
      assert.equal(action, 'result');
      return hub.result(identity, body.workId, body.attemptId, body.result);
    };
    const run = (result) => runOnce(send, outbox, async assignment => {
      assert.equal(assignment.profile, PROFILE);
      assert.equal(assignment.brief, sumBrief('17, 25'));
      assert.equal((await overview()).schedules[0].latestOccurrence.status, 'start-authorized');
      return result;
    });
    const result = { status: 'completed', answer: 42 };
    await run(result);
    const lastResult = { dueMs: due, workId: first.workId, completedAt: due, result };
    const slotBDue = due + 60_000;
    now = slotBDue + SCHEDULE_GRACE_MS + 1;
    const [overdue] = (await overview()).schedules;
    assert.equal(overdue.nextDueMs, slotBDue);
    assert.equal(overdue.nextOccurrenceOverdue, true);
    assert.deepEqual(overdue.lastResult, lastResult);
    now = due;
    hub.dispatch('approved', 'manual-work', sumBrief('1, 2'));
    now += 60_000;
    assert.equal(hub.tickSchedules()[0].status, 'skipped-busy');
    const skipped = (await overview()).schedules[0];
    assert.equal(skipped.latestOccurrence.status, 'skipped-busy');
    assert.deepEqual(skipped.lastResult, lastResult);
    assert.equal(skipped.nextDueMs, due + 120_000);
    assert.deepEqual(await history(), {
      status: 'ready',
      occurrences: [
        { dueMs: due + 60_000, status: 'skipped-busy' },
        { dueMs: due, status: 'result-recorded' },
      ],
    });
    const manual = hub.claim(identity);
    hub.start(identity, manual.workId, manual.attemptId);
    hub.result(identity, manual.workId, manual.attemptId, { status: 'completed', answer: 3 });
    assert.deepEqual((await overview()).schedules[0].lastResult, lastResult);

    now += 60_000;
    const [second] = hub.tickSchedules();
    assert.equal((await request('PATCH', { scheduleId: 'missing' })).status, 404);
    const paused = await (await request('PATCH', { scheduleId: args.scheduleId })).json();
    assert.equal(paused.enabled, false);
    assert.deepEqual(await (await request('PATCH', { scheduleId: args.scheduleId })).json(), paused);
    assert.equal((await (await request('POST', args)).json()).enabled, false);
    const failure = { status: 'worker-failed' };
    assert.equal((await run(failure)).workId, second.workId);
    now += 60_000;
    assert.deepEqual(hub.tickSchedules(), []);
    const [item] = (await overview()).schedules;
    assert.equal(item.nextDueMs, null);
    assert.deepEqual(item.lastResult, { dueMs: second.dueMs, workId: second.workId, completedAt: second.dueMs, result: failure });
    assert.equal(JSON.stringify(item).includes(identity.fingerprint), false);
    assert.equal(JSON.stringify(item).includes('attemptId'), false);
    const pausedHistory = await history();
    assert.deepEqual(pausedHistory.occurrences[0], { dueMs: second.dueMs, status: 'result-recorded' });

    const resume = { scheduleId: args.scheduleId, action: 'resume' };
    for (const malformed of [
      null, [], { action: 'resume' },
      { ...resume, action: 'stop' }, { ...resume, action: null },
      { ...resume, runner: args.runner }, { ...resume, ...hostMemoryPlan },
    ]) {
      assert.equal((await request('PATCH', malformed)).status, 400);
    }
    const duplicateAction = command(origin, 'PATCH', resume);
    duplicateAction.body = '{"scheduleId":"fixed-sum","action":"stop","action":"resume"}';
    assert.equal((await fetch(endpoint, duplicateAction)).status, 400);
    assert.equal((await request('PATCH', { ...resume, scheduleId: 'missing' })).status, 404);
    assert.equal((await fetch(endpoint, command('http://outside.test', 'PATCH', resume))).status, 403);
    const crossSiteResume = command(origin, 'PATCH', resume);
    crossSiteResume.headers['Sec-Fetch-Site'] = 'cross-site';
    assert.equal((await fetch(endpoint, crossSiteResume)).status, 403);
    assert.equal((await fetch(historyUrl, command(origin, 'PATCH', resume))).status, 404);
    assert.deepEqual((await overview()).schedules[0], item);

    const otherDue = now;
    hub.createSchedule('other', 'approved', new Date(otherDue).toISOString(), '60');
    for (let index = 0; index < 51; index++) {
      now = otherDue + index * 60_000;
      assert.equal(hub.tickSchedules().length, 1);
    }
    const otherHistory = await history(endpoint + '?scheduleId=other');
    assert.deepEqual(otherHistory.occurrences.map(({ dueMs }) => dueMs),
      Array.from({ length: 50 }, (_, index) => otherDue + (50 - index) * 60_000));
    assert.deepEqual(await history(), pausedHistory);

    hub.disableSchedule('other');
    const response = await request('PATCH', resume);
    assert.equal(response.status, 200);
    const resumed = await response.json();
    assert.deepEqual(resumed, { ...paused, enabled: true, nextDueMs: now + 60_000 });
    assert.deepEqual(hub.tickSchedules(), []);
    assert.deepEqual(await history(), pausedHistory);
    assert.deepEqual((await overview()).schedules[0].lastResult, item.lastResult);
    now = resumed.nextDueMs;
    assert.deepEqual(await (await request('PATCH', resume)).json(), resumed);
    const [next] = hub.tickSchedules();
    assert.equal(next.scheduleId, args.scheduleId);
    assert.equal(next.dueMs, resumed.nextDueMs);
    assert.equal(next.earlierSkipped, 0);
    assert.deepEqual(hub.tickSchedules(), []);
    assert.deepEqual((await history()).occurrences, [
      { dueMs: next.dueMs, status: 'assigned' },
      ...pausedHistory.occurrences,
    ]);

    const hostMemoryRunner = 'host-memory';
    const hostMemoryIdentity = enroll(hostMemoryRunner, now + 3600_000, true, Array(32).fill('AB').join(':'));
    hub.setHostMemoryCapability(hostMemoryIdentity);
    const advertised = await overview();
    assert.deepEqual(advertised.hostMemoryRunners, [hostMemoryRunner]);
    assert.deepEqual(advertised.hostMemoryPlan, hostMemoryPlan);
    assert.deepEqual([...advertised.runners].sort(), ['approved', hostMemoryRunner]);
    const accepted = await request('POST', {
      ...args, ...advertised.hostMemoryPlan,
      scheduleId: 'host-memory', runner: hostMemoryRunner, firstUtc: new Date(now + 60_000).toISOString(),
    });
    assert.equal(accepted.status, 200);
    const { plan, runner } = await accepted.json();
    assert.equal(runner, hostMemoryRunner);
    assert.deepEqual(plan, { kind: hostMemoryPlan.taskKind, planRevision: hostMemoryPlan.planRevision });
    assert.deepEqual(await history(endpoint + '?scheduleId=host-memory'), { status: 'ready', occurrences: [] });

  } finally {
    outbox.close();
    hub.close();
  }
});

test('schedule overview flags an enabled occurrence only after the grace period', (t) => {
  const due = Date.parse('2026-12-07T06:00:00Z');
  let now = due;
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  const runner = 'fixture-runner';
  const identity = { fingerprint: 'fixture-schedule', validFrom: due - 1000, validTo: due + 3600_000 };
  hub.join(identity, hub.invite(runner).token);
  hub.approve(runner, identity.fingerprint);
  const firstUtc = new Date(due).toISOString();
  hub.createSchedule('disabled', runner, firstUtc, '60');
  hub.createSchedule('enabled', runner, firstUtc, '60');
  hub.disableSchedule('disabled');

  for (const offset of [-1, 0, 1]) {
    now = due + SCHEDULE_GRACE_MS + offset;
    const [disabled, enabled] = hub.scheduleOverview().schedules;
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.nextOccurrenceOverdue, undefined);
    assert.equal(enabled.nextOccurrenceOverdue, offset === 1 ? true : undefined, `grace offset ${offset} ms`);
    assert.equal(enabled.nextDueMs, due);
    assert.equal(enabled.latestOccurrence, null);
  }
});

test('host-memory scheduling requires a current opt-in and preserves typed results and occurrence history', (t) => {
  let now = Date.parse('2026-12-07T06:00:00Z');
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  const runner = 'memory-runner';
  const identity = { fingerprint: Array(32).fill('AB').join(':'), validFrom: now - 1000, validTo: now + 3600_000 };
  const { kind, planRevision, wireProfile } = hostMemoryTask;
  const plan = { kind, planRevision };
  const firstDue = now + 299_000;
  const args = ['memory-schedule', runner, new Date(firstDue).toISOString(), '60'];
  const claimMemory = (peer = identity) => hub.claim(peer, undefined, undefined, undefined, wireProfile);

  hub.join(identity, hub.invite(runner).token);
  assert.throws(() => hub.setHostMemoryCapability(identity), { status: 403 });
  hub.approve(runner, identity.fingerprint);
  assert.throws(() => hub.setHostMemoryCapability({ ...identity, validTo: now }), { status: 403 });
  assert.throws(() => hub.createSchedule(...args, plan), { status: 403 });
  const lease = hub.setHostMemoryCapability(identity);
  assert.deepEqual(lease, { runner, profile: wireProfile, expiresAt: now + 300_000 });
  const schedule = hub.createSchedule(...args, plan);
  assert.deepEqual(schedule.plan, plan);
  assert.deepEqual(hub.createSchedule(...args, plan), schedule);
  assert.throws(() => hub.createSchedule(...args), { status: 409 });

  now = firstDue;
  assert.equal(hub.tickSchedules()[0].status, 'assigned');
  assert.equal(hub.claim(identity), null);
  assert.equal(claimMemory({ ...identity, validTo: now }), null);
  const { workId, attemptId, profile } = claimMemory();
  assert.equal(profile, wireProfile);
  now = lease.expiresAt;
  assert.equal(claimMemory(), null);
  assert.throws(() => hub.start(identity, workId, attemptId), { status: 403 });
  const renewal = hub.setHostMemoryCapability(identity);
  hub.start(identity, workId, attemptId);
  const sample = { status: 'completed', totalBytes: 4096, freeBytes: 1024, collectedAtMs: now };
  now = renewal.expiresAt;
  assert.throws(() => hub.result(identity, workId, attemptId, { ...sample, answer: 42 }), { status: 400 });
  assert.deepEqual(hub.result(identity, workId, attemptId, sample), { workId, attemptId, completedAt: now });
  const skipped = hub.tickSchedules()[0];
  assert.equal(skipped.status, 'skipped-runner-unavailable');
  assert.deepEqual(hub.scheduleOverview().schedules[0].lastResult.result, sample);
  assert.deepEqual(hub.scheduleHistory(args[0]), [
    { dueMs: skipped.dueMs, status: 'skipped-runner-unavailable',
      missed: { firstDueMs: firstDue + 60_000, earlierSkipped: 4, skippedLate: false, decidedAtMs: now } },
    { dueMs: firstDue, status: 'result-recorded' },
  ]);
  const previousHistory = hub.scheduleHistory(args[0]);
  const stopped = hub.disableSchedule(args[0]);
  assert.throws(() => hub.resumeSchedule(args[0]), { status: 403 });
  hub.setHostMemoryCapability(identity);
  assert.deepEqual(hub.createSchedule(...args, plan), stopped);
  assert.deepEqual(hub.resumeSchedule(args[0]), { ...stopped, enabled: true });
  assert.deepEqual(hub.tickSchedules(), []);
  assert.deepEqual(hub.scheduleHistory(args[0]), previousHistory);
});

test('revoking a host-memory Runner after claim blocks start and receipt', (t) => {
  const now = Date.parse('2026-12-07T07:00:00Z');
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  const runner = 'fixture-memory-revoked';
  const scheduleId = 'fixture-memory-fixed';
  const identity = { fingerprint: Array(32).fill('CD').join(':'), validFrom: now - 1000, validTo: now + 3600_000 };
  const { kind, planRevision, wireProfile } = hostMemoryTask;
  hub.join(identity, hub.invite(runner).token);
  hub.approve(runner, identity.fingerprint);
  hub.setHostMemoryCapability(identity);
  hub.createSchedule(scheduleId, runner, new Date(now).toISOString(), '60', { kind, planRevision });
  const [occurrence] = hub.tickSchedules();
  const { workId, attemptId, profile } = hub.claim(identity, undefined, undefined, undefined, wireProfile);
  assert.equal(workId, occurrence.workId);
  assert.equal(profile, wireProfile);
  assert.deepEqual(hub.scheduleOverview().hostMemoryRunners, [runner]);
  hub.revoke(runner);
  assert.throws(() => hub.start(identity, workId, attemptId), { status: 403 });
  assert.throws(() => hub.resumeSchedule(scheduleId), { status: 403 });
  const sample = { status: 'completed', totalBytes: 4096, freeBytes: 1024, collectedAtMs: now };
  assert.throws(() => hub.result(identity, workId, attemptId, sample), { status: 403 });
  assert.deepEqual(hub.scheduleOverview().hostMemoryRunners ?? [], []);
});

test('schedule management is opt-in and refuses missing files, unrelated databases, and configured snapshots', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'hub-schedule-configuration-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const off = await listen(t);
  assert.deepEqual(await (await fetch(off + api)).json(), { status: 'not-configured' });
  assert.equal((await fetch(off + api, command(off, 'PATCH', { scheduleId: 'any' }))).status, 503);
  const db = join(temp, 'missing.db');
  const live = await listen(t, { runnerScheduleDbPath: db });
  assert.equal((await fetch(live + api)).status, 503);
  assert.equal((await fetch(live + api, command(live, 'PATCH', { scheduleId: 'any' }))).status, 503);
  await assert.rejects(readFile(db), { code: 'ENOENT' });
  await writeFile(db, '');
  assert.equal((await fetch(live + api, command(live, 'PATCH', { scheduleId: 'any' }))).status, 503);
  assert.equal((await readFile(db)).length, 0);
  openHub(db).close();
  const alias = await listen(t, { runnerScheduleDbPath: db, runnerSnapshotPath: db });
  assert.equal((await fetch(alias + api)).status, 503);
  assert.equal((await fetch(alias + api, command(alias, 'PATCH', { scheduleId: 'any' }))).status, 503);
});

test('Tailnet and the read-only backend block schedule routes even with a live fixture ledger', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'hub-schedule-read-only-'));
  const db = join(temp, 'fixture.db');
  const now = Math.floor(Date.now() / 1000) * 1000;
  let hub;
  t.after(async () => {
    hub?.close();
    await rm(temp, { recursive: true, force: true });
  });
  hub = openHub(db, () => now);
  const identity = { fingerprint: 'fixture-approved', validFrom: now - 1000, validTo: now + 3600_000 };
  hub.join(identity, hub.invite('approved').token);
  hub.approve('approved', identity.fingerprint);
  const firstUtc = new Date(now + 3600_000).toISOString();
  const existing = hub.createSchedule('existing', 'approved', firstUtc, '60');
  const local = await listen(t, { runnerScheduleDbPath: db });
  const readOnly = await listen(t, { runnerScheduleDbPath: db, readOnlyData: { tasks: [] } });
  const config = { listenIP: '100.64.0.1', listenPort: 4318, backendPort: Number(new URL(local).port) };
  const host = `${config.listenIP}:${config.listenPort}`;
  const view = createView(config);
  view.prependListener('connection', socket => {
    Object.defineProperties(socket, {
      localAddress: { value: config.listenIP },
      remoteAddress: { value: '100.64.0.2' },
    });
  });
  view.listen(0, '127.0.0.1');
  await once(view, 'listening');
  t.after(() => new Promise(resolve => view.close(resolve)));

  const tailnetStatus = (path, method = 'GET', body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const headers = { Host: host, Origin: `http://${host}` };
    if (payload) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    const req = http.request({ hostname: '127.0.0.1', port: view.address().port, path, method, headers }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end(payload);
  });
  assert.equal((await fetch(local + api)).status, 200);
  for (const [method, body] of [
    ['POST', { scheduleId: 'new', runner: 'approved', firstUtc, intervalSeconds: '60' }],
    ['PATCH', { scheduleId: 'existing' }],
    ['PATCH', { scheduleId: 'existing', action: 'resume' }],
  ]) {
    assert.equal(await tailnetStatus(api, method, body), 403);
    assert.equal((await fetch(readOnly + api, command(readOnly, method, body))).status, 404);
  }
  const history = api + '?scheduleId=existing';
  assert.deepEqual(await (await fetch(local + history)).json(), { status: 'ready', occurrences: [] });
  for (const url of [api, history, page, page + '.mjs']) {
    assert.equal(await tailnetStatus(url), 404);
    assert.equal((await fetch(readOnly + url)).status, 404);
  }
  assert.deepEqual(hub.listSchedules(), [existing]);
});
