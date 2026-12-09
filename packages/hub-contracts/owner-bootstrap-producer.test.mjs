import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createOwnerPasskeyStore } from '../../apps/local-runner/owner-passkey-store.mjs';
import {
  isOwnerBootstrapChallengeCurrent,
  isOwnerBootstrapExchangeRequest,
  isOwnerBootstrapExchangeResult,
  isOwnerBootstrapFinishRequest,
  isOwnerBootstrapFinishResult,
} from './owner-bootstrap.mjs';

test('first-owner passkey store produces the shared wire messages', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE correction_queue_identity (singleton INTEGER PRIMARY KEY, id TEXT);
    INSERT INTO correction_queue_identity VALUES (1, 'queue-test');
    CREATE TABLE runners (runner TEXT, fingerprint TEXT);
    CREATE TABLE invitations (runner TEXT, expected_fingerprint TEXT);
  `);

  let now = 1_800_000_000_000;
  const store = createOwnerPasskeyStore({ verifiedDb: db, queueId: 'queue-test', clock: () => now });
  const origin = 'https://hub.example';
  const rpID = 'hub.example';
  const session = Object.freeze({ id: randomUUID(), signal: new AbortController().signal });
  let exchange;
  let verificationCalls = 0;
  const registration = store.createFirstOwnerRegistration({
    issuer: 'fixture',
    origin,
    rpID,
    readVerifiedInstalledStartupSession: () => session,
    verifyRegistrationResponse({ response, expectedChallenge }) {
      verificationCalls++;
      return {
        verified: expectedChallenge(exchange.publicKey.challenge),
        registrationInfo: {
          origin,
          rpID,
          userVerified: true,
          credentialType: 'public-key',
          credential: { id: response.id, publicKey: new Uint8Array([1]), counter: 0 },
        },
      };
    },
  });

  function start() {
    const grant = registration.authorize();
    assert.ok(grant);
    const request = { secret: grant.secret };
    assert.ok(isOwnerBootstrapExchangeRequest(request));
    const result = registration.browser.exchange(request.secret);
    assert.ok(isOwnerBootstrapExchangeResult(result));
    assert.equal(result.expiresAt, grant.expiresAt);
    assert.equal(isOwnerBootstrapChallengeCurrent(result.expiresAt, now), true);
    const finish = { challengeId: result.challengeId, response: { id: 'Yw' } };
    assert.ok(isOwnerBootstrapFinishRequest(finish));
    return { result, finish };
  }

  const expired = start();
  now = expired.result.expiresAt;
  assert.equal(isOwnerBootstrapChallengeCurrent(expired.result.expiresAt, now), false);
  assert.equal(await registration.browser.finish(expired.finish), undefined);
  assert.equal(verificationCalls, 0);

  const current = start();
  exchange = current.result;
  now = exchange.expiresAt - 1;
  const result = await registration.browser.finish(current.finish);
  assert.ok(isOwnerBootstrapFinishResult(result));
  assert.deepEqual(result, { credentialId: current.finish.response.id });
  assert.equal(verificationCalls, 1);
});
