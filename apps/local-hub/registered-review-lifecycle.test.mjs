import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openHub } from '../local-runner/storage.mjs';
import { createRegisteredReviewAdapter } from './registered-review-lifecycle.mjs';
import { createCanonicalIntakeDispatchReader, initReviewIntake } from './review-intake.mjs';
import { createLocalReviewIntake, createServer } from './server.mjs';

const scope = Object.freeze({
  runner: 'fixture-runner', fingerprint: Array(32).fill('AB').join(':'), repoId: 'fixture-repo',
  taskId: 'fixture-review', attemptId: 'correction:' + 'b'.repeat(64),
  repositoryId: '20', prId: '40', number: 7, headSha: 'a'.repeat(40),
  file: 'fixture.txt', expectedBytes: 1, expectedSha256: 'c'.repeat(64),
});
const workId = 'd'.repeat(64);

test('public startup rejects incomplete registered adapter configuration', async () => {
  const options = { path: join(tmpdir(), 'fixture-intake.sqlite'), operatorKey: 'f'.repeat(64),
    taskId: 'fixture-review', readReview() {}, correction: {} };
  assert.ok(await createLocalReviewIntake(options));
  for (const value of [undefined, null, false, {}]) {
    await assert.rejects(createLocalReviewIntake(options, { getRegisteredReviewAdapter: value }));
  }
  for (const result of [undefined, null, {}]) {
    await assert.rejects(createLocalReviewIntake(options, { getRegisteredReviewAdapter: () => result }));
  }
  await assert.rejects(createLocalReviewIntake(options, {
    getRegisteredReviewAdapter: () => { throw new Error('fixture getter failure'); },
  }), /fixture getter failure/);
  const complete = { preflightCorrection() {}, readCorrectionOutcome() {}, releaseCorrection() {} };
  for (const method of Object.keys(complete)) {
    const partial = { ...complete, [method]: undefined };
    await assert.rejects(createLocalReviewIntake(options, { getRegisteredReviewAdapter: () => partial }));
  }
});

test('held grant requires an open durable queue with an intake resolver', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hub-registered-readiness-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const intakePath = join(root, 'intake.sqlite');
  const queuePath = join(root, 'queue.sqlite');
  initReviewIntake(intakePath);
  const grant = { workId, scope, validFrom: 1000, validTo: 5000 };
  const stock = openHub(queuePath, () => 2000);
  try {
    assert.throws(() => createRegisteredReviewAdapter(grant, stock), { status: 503 });
    assert.equal(createCanonicalIntakeDispatchReader(queuePath)(workId), null);
  } finally {
    stock.close();
  }
  const missingPath = join(root, 'missing.sqlite');
  assert.equal(createCanonicalIntakeDispatchReader(missingPath)(workId), null);
  const resolveExpiredUnissuedApproval = createCanonicalIntakeDispatchReader(intakePath);
  const queue = openHub(queuePath, () => 2000, { resolveExpiredUnissuedApproval });
  try {
    assert.throws(() => createRegisteredReviewAdapter({ ...grant, validTo: 1000 }, queue), { status: 400 });
    assert.throws(() => createRegisteredReviewAdapter({ ...grant, scope: { ...scope, releasedAt: 1000 } }, queue),
      { status: 400 });
    const adapter = createRegisteredReviewAdapter(grant, queue);
    assert.ok(await createLocalReviewIntake({ path: intakePath, operatorKey: 'f'.repeat(64),
      taskId: scope.taskId, readReview() {}, correction: {} }, { getRegisteredReviewAdapter: () => adapter }));
    const release = Object.freeze({ ...scope, releasedAt: 1200, expiresAt: 2000 });
    assert.equal(adapter.preflightCorrection(workId, release), 2000);
    assert.equal(adapter.preflightCorrection(workId, { ...release, expiresAt: 5500 }), 5000);
    assert.throws(() => adapter.preflightCorrection(workId, { ...release, releasedAt: 999 }), { status: 403 });
    assert.throws(() => adapter.preflightCorrection(workId, { ...release, releasedAt: 5000, expiresAt: 5500 }),
      { status: 403 });
    assert.throws(() => adapter.preflightCorrection(workId, { ...release, expiresAt: 1200 }), { status: 400 });
    assert.throws(() => adapter.preflightCorrection(workId, { ...release, expectedSha256: 'e'.repeat(64) }),
      { status: 403 });
    assert.throws(() => adapter.releaseCorrection(workId, release), { status: 403 });
    assert.throws(() => adapter.readCorrectionOutcome(workId, release), { status: 403 });
    assert.equal(queue.inspect().tasks.length, 0);
  } finally {
    queue.close();
  }
  assert.throws(() => createRegisteredReviewAdapter(grant, queue), { status: 503 });
});

function readRow(path, sql, id) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).get(id);
  } finally {
    db.close();
  }
}

for (const unissued of [false, true]) {
  test(`loopback registered review uses the SQLite release for ${unissued ? 'non-issuance' : 'ACK and replay'}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'hub-registered-lifecycle-'));
    const path = join(root, 'intake.sqlite');
    const queuePath = join(root, 'queue.sqlite');
    let queue;
    let server;
    try {
      initReviewIntake(path);
      let now = 1000;
      let observationExpiry = 4100;
      const clock = () => now;
      const resolveExpiredUnissuedApproval = createCanonicalIntakeDispatchReader(path);
      queue = openHub(queuePath, clock, { resolveExpiredUnissuedApproval });
      const { runner, fingerprint, repoId, taskId, headSha, number } = scope;
      if (!unissued) {
        queue.join({ fingerprint, validFrom: 0, validTo: 6000 }, queue.invite(runner).token);
        queue.approve(runner, fingerprint);
      }
      const reviewRepo = 'fixture-owner/review';
      const operatorKey = 'f'.repeat(64);
      const input = { taskId, headSha, baseSha: 'b'.repeat(40) };
      const options = {
        path, operatorKey, taskId, reviewRepo, clock,
        correction: { repositoryId: scope.repositoryId, prepare: () => ({ file: scope.file }) },
        readReview: () => ({
          status: 'no-checks', repository: reviewRepo, number, pullState: 'open',
          repositoryId: 20, installationId: 10, ownerId: 30, pullId: 40,
          headSha, baseSha: input.baseSha, observedAt: clock(), expiresAt: observationExpiry,
        }),
      };
      const readTasks = () => ({ tasks: [{ id: taskId, project: 'Fixture',
        sourceUrl: `https://github.com/${reviewRepo}/pull/${number}` }] });
      let intake = await createLocalReviewIntake(options);
      const viewer = createServer(path, { reviewRepo, reviewHandler() {}, reviewIntake: intake });
      const [read] = viewer.listeners('request');
      const viewerOnly = '/local-review/api/intake';
      const operatorRoute = '/local-review/api/intake-operator';
      let fixtureIngress = false;
      // Use the existing synthetic ingress pattern while preserving the stock viewer gate.
      server = createHttpServer((req, res) => {
        if (!fixtureIngress || ![viewerOnly, operatorRoute].includes(req.url)) return read(req, res);
        const reply = (status, json) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(json);
        };
        return intake.handle(req, { readTasks, elevated: req.url === operatorRoute, host: req.headers.host, reply });
      });
      const listen = async () => {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        return `http://127.0.0.1:${server.address().port}`;
      };
      const close = async () => {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      };
      let origin = await listen();
      const call = async (body, key) => {
        const headers = key === undefined
          ? { origin, 'sec-fetch-site': 'same-origin', 'x-hub-review': '1' }
          : { authorization: `Bearer ${key}` };
        const res = await fetch(origin + (key === undefined ? viewerOnly : operatorRoute), {
          method: 'POST', headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ ...input, ...body }),
        });
        return { status: res.status, body: await res.json() };
      };

      assert.equal((await call({ operation: 'inspect' })).status, 405);
      assert.equal((await call({ operation: 'inspect' }, operatorKey)).status, 405);
      fixtureIngress = true;
      const inspected = await call({ operation: 'inspect' });
      assert.equal(inspected.status, 200);
      const { scopeId } = inspected.body.scope;
      assert.equal((await call({ operation: 'submit', scopeId, feedback: 'Fixture feedback' })).status, 200);
      const direct = await call({ operation: 'direct', scopeId });
      assert.equal(direct.status, 200);
      const { attemptId } = direct.body.attempt;
      const grant = { workId: scopeId, scope: { ...scope, attemptId }, validFrom: 1000, validTo: 3000 };
      const build = async (held = grant, loseAck = false) => {
        intake = await createLocalReviewIntake(options, {
          getRegisteredReviewAdapter: () => {
            const adapter = createRegisteredReviewAdapter(held, queue);
            if (!loseAck) return adapter;
            return { ...adapter, releaseCorrection(id, release) {
              adapter.releaseCorrection(id, release);
              throw new Error('Lost fixture ACK');
            } };
          },
        });
      };
      await close();
      await build();
      // Choose both actual times after constructing the adapter, before the Hub listens again.
      now += 347;
      observationExpiry += 83;
      origin = await listen();
      const startBody = { operation: 'start-correction', scopeId, attemptId };
      const start = () => call(startBody, operatorKey);
      const observe = () => call({ ...startBody, operation: 'observe-correction' }, operatorKey);
      const attempt = () => JSON.parse(readRow(path, 'SELECT attempt FROM intake WHERE id = ?', scopeId).attempt);
      const dispatch = () => attempt().dispatch;
      const queueRelease = () => readRow(queuePath, 'SELECT release FROM correction_releases WHERE work_id = ?', scopeId);
      assert.equal((await call(startBody, '0'.repeat(64))).status, 403);
      assert.equal(dispatch(), undefined);
      assert.equal(resolveExpiredUnissuedApproval(scopeId), null);
      const assigned = attempt();
      const queueBefore = queue.inspect();
      for (const held of [
        { ...grant, validFrom: now + 1 },
        { ...grant, validTo: now },
        { ...grant, workId },
        { ...grant, scope: { ...grant.scope, headSha: 'e'.repeat(40) } },
        { ...grant, scope: { ...grant.scope, file: 'other.txt' } },
      ]) {
        await build(held);
        assert.deepEqual(await start(), { status: 403, body: { error: 'Registered review grant mismatch' } });
        assert.deepEqual(attempt(), assigned);
        assert.deepEqual(queue.inspect(), queueBefore);
        assert.equal(queueRelease(), undefined);
      }
      await build();
      assert.equal((await start()).status, 403); // Repository approval is still required.
      const { release } = dispatch();
      assert.deepEqual(release, { ...grant.scope, releasedAt: now, expiresAt: grant.validTo });
      assert.deepEqual(resolveExpiredUnissuedApproval(scopeId), { workId: scopeId, release });
      assert.equal(resolveExpiredUnissuedApproval(workId), null);
      assert.equal(queue.inspect().tasks.length, 0);
      if (!unissued) queue.approveGit(runner, fingerprint, repoId);

      for (const [held, expected] of [
        [{ ...grant, validFrom: release.releasedAt + 1 }, { status: 403, body: { error: 'Registered review grant mismatch' } }],
        [{ ...grant, validTo: release.expiresAt - 1 }, { status: 403, body: { error: 'Registered review grant mismatch' } }],
        [{ ...grant, workId }, { status: 403, body: { error: 'Registered review grant mismatch' } }],
        [{ ...grant, scope: { ...grant.scope, headSha: 'e'.repeat(40) } }, { status: 403, body: { error: 'Registered review grant mismatch' } }],
        [{ ...grant, scope: { ...grant.scope, expectedSha256: 'e'.repeat(64) } }, { status: 409, body: { error: 'stale-dispatch' } }],
      ]) {
        await build(held);
        assert.deepEqual(await start(), expected);
        assert.deepEqual(dispatch(), { release });
        assert.equal(queue.inspect().tasks.length, 0);
      }

      // Snapshot the approved grant. Later host-side mutation has no effect.
      const approvedGrant = structuredClone(grant);
      await build(grant, !unissued);
      grant.scope.headSha = 'e'.repeat(40);
      grant.validTo = now;
      now += 19;
      if (unissued) {
        assert.equal((await observe()).body.runnerState, 'unavailable');
        now = release.expiresAt;
        assert.throws(() => queue.readCorrectionOutcome(scopeId, {
          ...release, expectedSha256: 'e'.repeat(64),
        }), { status: 403 });
        assert.equal((await call({ ...startBody, operation: 'observe-correction' }, '0'.repeat(64))).status, 403);
        assert.equal((await call({ ...startBody, operation: 'observe-correction', headSha: 'e'.repeat(40) },
          operatorKey)).status, 409);
        assert.equal(dispatch().terminal, undefined);
        const expired = await observe();
        assert.equal(expired.status, 200);
        assert.equal(expired.body.runnerState, 'expired-unissued');
        assert.deepEqual(expired.body.attempt.dispatch, { status: 'expired-unissued', outcome: 'expired-unissued' });
        assert.deepEqual(dispatch().terminal, { status: 'expired-unissued', workId: scopeId, release });
        const row = readRow(queuePath, 'SELECT release FROM expired_correction_releases WHERE work_id = ?', scopeId);
        assert.deepEqual(JSON.parse(row.release), release);
        assert.deepEqual(queue.inspect(), { runners: [], tasks: [], gitGrants: [] });
        assert.equal(resolveExpiredUnissuedApproval(scopeId), null);
        assert.deepEqual(await observe(), expired);
        return;
      }

      assert.equal((await start()).status, 503);
      assert.deepEqual(dispatch(), { release });
      const row = queueRelease();
      assert.deepEqual(JSON.parse(row.release), release);
      await build(approvedGrant);
      const accepted = await start();
      assert.equal(accepted.status, 202);
      assert.deepEqual(accepted.body.attempt.dispatch, { status: 'accepted' });
      assert.deepEqual(dispatch(), { release, receipt: { workId: scopeId, runner } });
      assert.equal(resolveExpiredUnissuedApproval(scopeId), null);
      assert.deepEqual(await start(), accepted);
      assert.deepEqual(queueRelease(), row);
      assert.equal(queue.inspect().tasks.length, 1);
      queue.revoke(runner);
      assert.equal((await start()).status, 403);
      assert.equal((await observe()).body.runnerState, 'unavailable');
      now = release.expiresAt;
      const expired = await observe();
      assert.equal(expired.status, 200);
      assert.equal(expired.body.runnerState, 'expired-unstarted');
      assert.deepEqual(dispatch().terminal.release, release);
    } finally {
      if (server?.listening) await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
      queue?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
