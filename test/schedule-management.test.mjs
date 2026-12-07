import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from '../apps/local-hub/server.mjs';
import { viewRejection } from '../apps/local-hub/tailnet-view.mjs';
import { PROFILE, sumBrief } from '../apps/local-runner/protocol.mjs';
import { runOnce } from '../apps/local-runner/runner.mjs';
import { openOutbox } from '../apps/local-runner/sqlite.mjs';
import { openHub } from '../apps/local-runner/storage.mjs';

const api = '/api/local/schedules';
const page = '/management/schedules';

async function listen(t, options) {
  const server = createServer(undefined, options);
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
  const hub = openHub(db, () => now);
  const outbox = openOutbox(':memory:');
  try {
    function enroll(runner, validTo, approve) {
      const identity = { fingerprint: 'fixture-' + runner, validFrom: due - 120_000, validTo };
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
      latestOccurrence: null, lastResult: null,
    }]);

    const [first] = hub.tickSchedules();
    assert.equal((await overview()).schedules[0].latestOccurrence.status, 'assigned');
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
    hub.dispatch('approved', 'manual-work', sumBrief('1, 2'));
    now += 60_000;
    assert.equal(hub.tickSchedules()[0].status, 'skipped-busy');
    const skipped = (await overview()).schedules[0];
    assert.equal(skipped.latestOccurrence.status, 'skipped-busy');
    assert.deepEqual(skipped.lastResult, lastResult);
    assert.equal(skipped.nextDueMs, due + 120_000);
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
  } finally {
    outbox.close();
    hub.close();
  }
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

test('Tailnet read-only access blocks the localhost schedule API and page', () => {
  const config = { listenIP: '100.64.0.1', listenPort: 4318, backendPort: 4317 };
  const host = `${config.listenIP}:${config.listenPort}`;
  const req = { socket: { localAddress: config.listenIP, remoteAddress: '100.64.0.2' }, headers: { host },
    rawHeaders: ['Host', host] };
  for (const method of ['POST', 'PATCH']) assert.equal(viewRejection({ ...req, method, url: api }, config)[0], 403);
  for (const url of [api, page, page + '.mjs']) assert.equal(viewRejection({ ...req, method: 'GET', url }, config)[0], 404);
});
