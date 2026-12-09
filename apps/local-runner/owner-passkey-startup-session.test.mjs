import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { openFirstOwnerRegistration } from '../local-hub/owner-enrollment.mjs';
import { createOwnerPasskeyStore } from './owner-passkey-store.mjs';
import { openDatabase } from './sqlite.mjs';

const token = () => randomBytes(32).toString('base64url');
const origin = 'https://hub.example.test';
const queueId = 'queue-1';

const queueFixture = `
  CREATE TABLE correction_queue_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE invitations (
    runner TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL,
    expected_fingerprint TEXT
  ) STRICT;
  CREATE TABLE runners (
    runner TEXT PRIMARY KEY REFERENCES invitations(runner), fingerprint TEXT UNIQUE NOT NULL,
    cert_until INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'revoked')),
    windows_provider_target TEXT
  ) STRICT;
  INSERT INTO correction_queue_identity VALUES (1, '${queueId}');
`;

function fixture(t) {
  const db = openDatabase(':memory:', queueFixture);
  t.after(() => db.close());
  const time = { now: 1000 };
  const store = createOwnerPasskeyStore({ verifiedDb: db, queueId, clock: () => time.now });
  return {
    db,
    time,
    open(readVerifiedInstalledStartupSession, verifyRegistrationResponse) {
      return openFirstOwnerRegistration({ openOwnerPasskeyStore: () => ({ store }) }, {
        origin, rpID: 'hub.example.test', issuer: 'fixture',
        readVerifiedInstalledStartupSession, verifyRegistrationResponse,
      });
    },
  };
}

function startup() {
  const controller = new AbortController();
  return { controller, session: Object.freeze({ id: randomUUID(), signal: controller.signal }) };
}

function finishRequest(exchange) {
  const id = token();
  return {
    challengeId: exchange.challengeId,
    response: {
      id, rawId: id, type: 'public-key', clientExtensionResults: {},
      response: {
        clientDataJSON: Buffer.from(JSON.stringify({
          type: 'webauthn.create', challenge: exchange.publicKey?.challenge, origin,
        })).toString('base64url'),
        attestationObject: token(),
      },
    },
  };
}

function registrationVerifier(beforeReturn = async () => {}) {
  return async ({ response, expectedChallenge }) => {
    const clientData = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString());
    assert.equal(expectedChallenge(clientData.challenge), true);
    await beforeReturn();
    return {
      verified: true,
      registrationInfo: {
        origin, rpID: 'hub.example.test', userVerified: true, credentialType: 'public-key',
        credential: { id: response.id, publicKey: Uint8Array.of(3, 4), counter: 0 },
      },
    };
  };
}

test('first-owner registration stays disabled without an installed startup session', async t => {
  const { open } = fixture(t);
  const { authorize, browser } = open(undefined, assert.fail);
  assert.equal(authorize(), undefined);
  assert.equal(browser.exchange(token()), undefined);
  assert.equal(await browser.finish(finishRequest({ challengeId: token() })), undefined);
});

test('another startup session cannot exchange a grant, replace it, or finish its challenge', async t => {
  const { open } = fixture(t);
  const first = startup();
  const second = startup();
  const a = open(() => first.session, assert.fail);
  const b = open(() => second.session, assert.fail);
  const { secret } = a.authorize();
  assert.equal(b.browser.exchange(secret), undefined);
  assert.equal(b.authorize(), undefined);
  const request = finishRequest(a.browser.exchange(secret));
  assert.equal(await b.browser.finish(request), undefined);
});

test('an expired registration challenge cannot be finished in the same startup session', async t => {
  const { db, open, time } = fixture(t);
  const { session } = startup();
  const verify = t.mock.fn(registrationVerifier());
  const { authorize, browser } = open(() => session, verify);
  const exchange = browser.exchange(authorize().secret);
  assert.ok(Number.isFinite(exchange.expiresAt));
  assert.ok(exchange.expiresAt > time.now);
  const request = finishRequest(exchange);
  time.now = exchange.expiresAt + 1;
  assert.equal(await browser.finish(request), undefined);
  assert.equal(verify.mock.callCount(), 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM owner_passkey_credentials').get().n, 0);
});

test('stop during WebAuthn verification prevents registration from committing', async t => {
  const { db, open } = fixture(t);
  const { session, controller } = startup();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const verify = registrationVerifier(() => {
    entered.resolve();
    return release.promise;
  });
  const { authorize, browser } = open(() => session, verify);
  const exchange = browser.exchange(authorize().secret);
  const finishing = browser.finish(finishRequest(exchange));
  await Promise.race([entered.promise, finishing.then(() => assert.fail('Verifier was not reached'))]);
  controller.abort();
  release.resolve();
  assert.equal(await finishing, undefined);
  assert.equal(authorize(), undefined);
  assert.equal(db.prepare('SELECT count(*) AS n FROM owner_passkey_credentials').get().n, 0);
});

test('stop after the registration commit preserves the confirmed credential', async t => {
  const { db, open } = fixture(t);
  const { session, controller } = startup();
  const { authorize, browser } = open(() => session, registrationVerifier());
  const exchange = browser.exchange(authorize().secret);
  const request = finishRequest(exchange);
  assert.deepEqual(await browser.finish(request), { credentialId: request.response.id });
  controller.abort();
  assert.equal(db.prepare('SELECT credential_id FROM owner_passkey_credentials').get().credential_id, request.response.id);
});
