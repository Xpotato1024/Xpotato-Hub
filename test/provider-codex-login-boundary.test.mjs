import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexLogin } from '../apps/local-hub/provider-codex-login.mjs';

const target = {
  runnerId: 'fixture-runner',
  endpointId: 'fixture-endpoint',
  profileId: 'fixture-profile',
};
const now = 60_000;
const validTo = now + 600_000;
const runner = { fingerprint: 'a'.repeat(64), validTo };
const otherRunner = { fingerprint: 'b'.repeat(64), validTo };
const code = 'FIXTURE-123';

async function setup(t) {
  const registrations = new Map([[runner.fingerprint, runner.validTo]]);
  let grantDeadline = validTo;
  let intent;

  const isRegistered = peer =>
    registrations.get(peer.fingerprint) === peer.validTo && peer.validTo > now;

  const login = createCodexLogin({
    target,
    executionIdentity: 'fixture-owner',
    codexHome: 'fixture-home',
    clock: () => now,
    authorize: async () => grantDeadline,
    isRegistered,
    issueIntent(deadline) {
      if (intent || !isRegistered(runner) || deadline <= now) return false;
      intent = { fingerprint: runner.fingerprint, deadline };
      return true;
    },
    claimIntent(peer) {
      if (!intent || intent.deadline <= now || intent.fingerprint !== peer.fingerprint ||
          !isRegistered(peer)) return false;
      intent = undefined;
      return true;
    },
  });
  t.after(() => login.close());

  const { profileToken } = await login.runner(runner, { state: 'probe' });
  const ready = peer => login.runner(peer, { state: 'ready', profileToken });
  const status = () => login.owner('status', target);
  await ready(runner);
  assert.deepEqual(await login.owner('start', target), { state: 'queued' });

  return {
    login,
    ready,
    status,
    revokeGrant() { grantDeadline = 0; },
    restoreGrant() { grantDeadline = validTo; },
    revokeRunner() { registrations.delete(runner.fingerprint); },
    registerRunner() { registrations.set(runner.fingerprint, runner.validTo); },
    registerOtherRunner() { registrations.set(otherRunner.fingerprint, otherRunner.validTo); },
  };
}

function waitingReport(offer) {
  assert.equal(typeof offer.attemptId, 'string');
  return { attemptId: offer.attemptId, state: 'waiting', code, expiresAt: now + 10_000 };
}

test('a different mTLS identity cannot take or report on the login request', async t => {
  const { login, ready, status, registerOtherRunner } = await setup(t);

  await assert.rejects(ready(otherRunner), /Runner is not authorized/u);
  assert.deepEqual(await status(), { state: 'queued' });

  const report = waitingReport(await ready({ ...runner }));
  registerOtherRunner();
  await assert.rejects(login.runner(otherRunner, report), /No current login attempt/u);
  assert.deepEqual(await status(), { state: 'starting' });

  assert.deepEqual(await login.runner({ ...runner }, report), { accepted: true });
  const snapshot = await status();
  assert.equal(snapshot.state, 'waiting');
  assert.equal(snapshot.code, code);
});

test('revoking the grant after issue prevents the queued request from being claimed', async t => {
  const { ready, status, revokeGrant, restoreGrant } = await setup(t);

  revokeGrant();
  await assert.rejects(ready(runner), /Runner is not authorized/u);
  restoreGrant();

  assert.deepEqual(await ready(runner), {});
  assert.deepEqual(await status(), { state: 'idle' });
});

test('revoking registration during a held offer clears its published challenge', async t => {
  const { login, ready, status, revokeRunner, registerRunner } = await setup(t);
  const report = waitingReport(await ready(runner));
  assert.deepEqual(await login.runner(runner, report), { accepted: true });
  assert.equal((await status()).code, code);

  revokeRunner();
  const confirmation = { attemptId: report.attemptId, state: 'confirming' };
  await assert.rejects(login.runner(runner, confirmation), /Runner is not authorized/u);
  assert.deepEqual(await status(), { state: 'idle' });

  registerRunner();
  await assert.rejects(login.runner(runner, confirmation), /No current login attempt/u);
  assert.deepEqual(await status(), { state: 'idle' });
});
