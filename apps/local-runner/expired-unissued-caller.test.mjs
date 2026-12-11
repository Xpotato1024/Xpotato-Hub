import assert from 'node:assert/strict';
import test from 'node:test';
import { openHub } from './storage.mjs';

test('a held intake binding can prove an expired unissued release without enrolling a runner', t => {
  let now = 1000;
  const release = { runner: 'fixture-runner', fingerprint: Array(32).fill('AB').join(':'),
    repoId: 'fixture-repo', taskId: 'fixture-task', attemptId: `correction:${'a'.repeat(64)}`,
    repositoryId: '1', prId: '2', number: 3, headSha: 'b'.repeat(40), file: 'fixture.txt',
    expectedBytes: 1, expectedSha256: 'c'.repeat(64), releasedAt: 1000, expiresAt: 2000 };
  const workId = 'fixture-work';
  let held = { workId, release: structuredClone(release) };
  let throws = false;
  const hub = openHub(':memory:', () => now, { resolveExpiredUnissuedApproval: id => {
    if (throws) throw new Error('unavailable');
    return id === held?.workId ? structuredClone(held) : null;
  } });
  const stock = openHub(':memory:', () => now);
  t.after(() => { hub.close(); stock.close(); });
  // This closure represents an already authenticated Hub caller holding its intake binding.
  const caller = (queue, id = workId, value = release) => queue.readCorrectionOutcome(id, value);
  assert.equal(caller(hub), null);
  now = 2000;
  assert.throws(() => caller(stock), { status: 403 });
  throws = true;
  assert.throws(() => caller(hub), { status: 403 });
  throws = false;
  held = { workId, release: { ...release, headSha: 'd'.repeat(40) } };
  assert.throws(() => caller(hub), { status: 403 });
  held = null;
  assert.throws(() => caller(hub), { status: 403 });
  held = { workId, release: structuredClone(release) };
  const outcome = { status: 'expired-unissued', workId, release };
  assert.deepEqual(caller(hub), outcome);
  assert.throws(() => caller(hub, 'other-work'), { status: 409 });
  assert.throws(() => caller(hub, workId, { ...release, headSha: 'd'.repeat(40) }), { status: 409 });
  now = 1000;
  assert.deepEqual(caller(hub), outcome);
  assert.deepEqual(hub.inspect(), { runners: [], tasks: [], gitGrants: [] });
  assert.throws(() => hub.releaseCorrection(workId, release), { status: 403 });
  now = 2000;
  assert.throws(() => caller(stock), { status: 403 });
  assert.deepEqual(stock.inspect(), { runners: [], tasks: [], gitGrants: [] });
});
