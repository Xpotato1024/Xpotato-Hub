import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { openDatabase } from '../local-runner/sqlite.mjs';
import { openExistingCorrectionQueue, openHub } from '../local-runner/storage.mjs';
import { createOwnerPasskeyStore } from '../local-runner/owner-passkey-store.mjs';
import { openOwnerEnrollmentCeremony } from './owner-enrollment.mjs';
import { createOwnerWebAuthnVerifier } from './owner-webauthn.mjs';

const fingerprint = 'AB:'.repeat(31) + 'AB';
const otherFingerprint = 'CD:'.repeat(31) + 'CD';
const binding = {
  issuer: 'owner-fixture', action: 'approve', caseId: 'case-1', queueId: 'queue-1',
  runner: 'runner-1', fingerprint,
};
const target = {
  ...binding, origin: 'https://hub.example.test', rpID: 'example.test', credentialId: 'fixture-owner',
};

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
  INSERT INTO correction_queue_identity VALUES (1, 'queue-1');
  INSERT INTO invitations VALUES ('runner-1', 'fixture-digest', 999999, '${fingerprint}');
  INSERT INTO runners VALUES ('runner-1', '${fingerprint}', 999999, 'pending', NULL);
`;

function seedCredential(db) {
  db.prepare(`
    INSERT INTO owner_passkey_credentials
      (issuer, origin, rp_id, credential_id, version, public_key, counter, active)
    VALUES (?, ?, ?, ?, 'v1', ?, 0, 1)
  `).run(target.issuer, target.origin, target.rpID, target.credentialId, Uint8Array.of(1, 2));
}

function fixture(t, { seed = true, db = openDatabase(':memory:', queueFixture) } = {}) {
  t.after(() => db.close());
  const time = { now: 1000 };
  const store = createOwnerPasskeyStore({ verifiedDb: db, queueId: target.queueId, clock: () => time.now });
  if (seed) seedCredential(db);
  return { store, time, db };
}

function assertion(store, scope, newCounter) {
  const { challenge, credential } = store.read(scope);
  return {
    scope, expectedChallenge: challenge.value, expiresAt: challenge.expiresAt,
    credentialVersion: credential.version, counter: credential.counter, newCounter,
  };
}

const registrationOrigin = 'https://hub.example.test:8443';

function registrationFixture(t) {
  const { store, db, time } = fixture(t, { seed: false });
  const credential = { id: 'new-owner', publicKey: Uint8Array.of(3, 4), counter: 0 };
  const registered = {
    credential, origin: registrationOrigin, rpID: target.rpID, userVerified: true, credentialType: 'public-key',
  };
  const checks = { duringVerification: async () => {} };
  const session = Object.freeze({ id: randomUUID(), signal: new AbortController().signal });
  const open = config => store.createFirstOwnerRegistration({
    issuer: target.issuer, origin: registrationOrigin, rpID: target.rpID,
    readVerifiedInstalledStartupSession: () => session,
    async verifyRegistrationResponse(options) {
      assert.equal(options.expectedOrigin, registrationOrigin);
      assert.equal(options.expectedRPID, target.rpID);
      assert.equal(options.expectedType, 'webauthn.create');
      assert.equal(options.requireUserPresence, true);
      assert.equal(options.requireUserVerification, true);
      assert.deepEqual(options.supportedAlgorithmIDs, [-7, -257]);
      const { response } = options;
      if (!options.expectedChallenge(response.challenge)) throw new Error('Wrong challenge');
      await checks.duringVerification();
      return { verified: true, registrationInfo: { ...registered, origin: response.origin } };
    },
    ...config,
  });
  const input = (options, overrides) => ({
    challengeId: options.challengeId,
    response: { id: credential.id, challenge: options.publicKey.challenge, origin: registrationOrigin, ...overrides },
  });
  const count = () => db.prepare('SELECT count(*) AS total FROM owner_passkey_credentials').get().total;
  return { open, db, time, input, count, checks, credential };
}

test('first owner registration exchanges explicit consent once and pins the full HTTPS origin', async t => {
  const { open, db, input, count, credential } = registrationFixture(t);
  const store = open();
  assert.equal(store.browser.exchange('A'.repeat(43)), undefined);
  const consent = store.authorize();
  const options = store.browser.exchange(consent.secret);
  assert.equal(options.expiresAt, consent.expiresAt);
  assert.equal(options.publicKey.rp.id, target.rpID);
  assert.equal(options.publicKey.authenticatorSelection.userVerification, 'required');
  assert.notEqual(options.publicKey.challenge, consent.secret);
  const row = db.prepare('SELECT * FROM owner_passkey_registration_attempts').get();
  assert.match(row.secret_digest, /^(?:[0-9a-f]{64}:)[0-9a-f]{64}$/u);
  assert.match(row.challenge_digest, /^[0-9a-f]{64}$/u);
  assert.equal(Object.values(row).includes(consent.secret), false);
  assert.equal(Object.values(row).includes(options.publicKey.challenge), false);
  assert.equal(store.browser.exchange(consent.secret), undefined);

  for (const origin of ['https://hub.example.test:9443', 'https://other.example.test:8443']) {
    const changed = open({ origin });
    assert.equal(changed.authorize(), undefined);
    assert.equal(await changed.browser.finish(input(options)), undefined);
    assert.equal(await store.browser.finish(input(options, { origin })), undefined);
  }
  assert.equal(await store.browser.finish(input(options, { challenge: consent.secret })), undefined);
  assert.equal(count(), 0);
  assert.deepEqual(await open().browser.finish(input(options)), { credentialId: credential.id });
  assert.equal(await store.browser.finish(input(options)), undefined);
  assert.equal(store.authorize(), undefined);
  assert.equal(db.prepare('SELECT count(*) AS total FROM owner_passkey_registration_attempts').get().total, 0);
  const saved = db.prepare('SELECT * FROM owner_passkey_credentials').get();
  assert.deepEqual({ ...saved, version: undefined }, {
    issuer: target.issuer, origin: registrationOrigin, rp_id: target.rpID, credential_id: credential.id,
    version: undefined, public_key: credential.publicKey, counter: credential.counter, active: 1,
  });
  assert.ok(saved.version);
});

test('expired consent and a challenge expiring during WebAuthn verification cannot enroll', async t => {
  const { open, time, input, count, checks } = registrationFixture(t);
  const store = open();
  const consent = store.authorize();
  time.now = consent.expiresAt;
  assert.equal(store.browser.exchange(consent.secret), undefined);

  const options = store.browser.exchange(store.authorize().secret);
  checks.duringVerification = async () => { time.now = options.expiresAt; };
  assert.equal(await store.browser.finish(input(options)), undefined);
  assert.equal(count(), 0);
});

test('redisplay replaces the grant and prevents an in-flight registration from committing', async t => {
  const { open, db, input, count, checks, credential } = registrationFixture(t);
  const first = open();
  const second = open();
  const staleGrant = first.authorize();
  const firstInput = input(first.browser.exchange(first.authorize().secret));
  assert.equal(first.browser.exchange(staleGrant.secret), undefined);
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  let started = false;
  checks.duringVerification = () => {
    started = true;
    return paused;
  };
  const competing = first.browser.finish(firstInput);
  try {
    assert.equal(started, true);
    const replacement = second.authorize();
    assert.equal(db.prepare('SELECT count(*) AS total FROM owner_passkey_registration_attempts').get().total, 1);
    checks.duringVerification = async () => {};
    assert.equal(await first.browser.finish(firstInput), undefined);
    const secondInput = input(second.browser.exchange(replacement.secret));
    assert.deepEqual(await second.browser.finish(secondInput), { credentialId: credential.id });
  } finally {
    resume();
  }
  assert.equal(await competing, undefined);
  assert.equal(count(), 1);
});

test('any pre-existing credential blocks initial registration, including an inactive foreign credential', async t => {
  const { open, db, input, count, checks } = registrationFixture(t);
  const store = open();
  const options = store.browser.exchange(store.authorize().secret);
  checks.duringVerification = async () => {
    seedCredential(db);
    db.exec("UPDATE owner_passkey_credentials SET active = 0, issuer = 'foreign-owner'");
  };
  assert.equal(await store.browser.finish(input(options)), undefined);
  assert.equal(store.authorize(), undefined);
  assert.equal(count(), 1);
});

test('private owner enrollment rechecks authorization and spends each proof once on the verified queue', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hub-owner-enrollment-')));
  const file = join(root, 'queue.sqlite');
  let hub;
  let writer;
  t.after(() => {
    writer?.close();
    hub?.close();
    rmSync(file, { force: true });
    rmdirSync(root);
  });
  openHub(file).close();
  hub = openExistingCorrectionQueue(file, { initialize: false });
  writer = openDatabase(file, 'PRAGMA trusted_schema = OFF;');

  const now = Date.now();
  const expiresAt = now + 60_000;
  const peer = Object.freeze({ fingerprint, validFrom: now - 1, validTo: expiresAt });
  const invitation = hub.invite(binding.runner, fingerprint);
  assert.equal(hub.join(peer, invitation.token).state, 'pending');
  const queueId = hub.correctionQueueId();
  assert.equal(writer.prepare('SELECT id FROM correction_queue_identity WHERE singleton = 1').get().id, queueId);
  const selected = { caseId: binding.caseId, queueId, runner: binding.runner, fingerprint };
  const { origin, rpID, issuer, credentialId } = target;
  const owner = Object.freeze({});
  let hasAccess = true;
  let matchingCase = true;
  let signatureCalls = 0;
  let duringVerification = () => {};
  const cases = [
    { ...selected, issuer, action: 'approve' },
    { ...selected, issuer, action: 'approve', caseId: 'case-2' },
    { ...selected, issuer, action: 'revoke' },
  ];
  const ceremony = openOwnerEnrollmentCeremony(hub, {
    origin, rpID, issuer, ownerCredentialIds: [credentialId],
    verifyOwnerAccess: (context, scope) => hasAccess && context === owner &&
      scope.credentialId === credentialId && scope.issuer === issuer,
    readVerifiedCase: ({ action, caseId }) => ({
      ...cases.find(entry => entry.action === action && entry.caseId === caseId),
      expiresAt, fingerprint: matchingCase ? fingerprint : otherFingerprint, peer,
    }),
    async verifyAuthenticationResponse(options) {
      signatureCalls++;
      assert.equal(options.requireUserVerification, true);
      assert.equal(options.credential.id, credentialId);
      duringVerification();
      return {
        verified: true,
        authenticationInfo: {
          credentialID: credentialId, origin, rpID, userVerified: true, newCounter: options.credential.counter + 1,
        },
      };
    },
  });
  const issue = (action = 'approve') => ceremony.issue(owner, action, selected, credentialId);
  const apply = (action, options, selection = selected, context = owner) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(selection))]), {
      method: 'POST', url: `/api/local/owner-enrollment/${action}`,
      headersDistinct: { origin: [origin], 'content-type': ['application/json'], 'sec-fetch-site': ['same-origin'] },
    });
    return ceremony.handle(req, context, { challengeId: options.challengeId, response: { id: credentialId } });
  };
  const state = () => writer.prepare('SELECT state FROM runners WHERE runner = ?').get(selected.runner).state;
  const denial = /所有者と登録対象を確認できません/u;

  assert.throws(() => issue(), denial);
  seedCredential(writer);
  assert.throws(() => ceremony.issue(undefined, 'approve', selected, credentialId), denial);
  await assert.rejects(apply('approve', { challengeId: 'missing' }, selected, {}), denial);
  const approval = issue();
  assert.equal(approval.expiresAt, expiresAt);
  matchingCase = false;
  await assert.rejects(apply('approve', approval), denial);
  matchingCase = true;
  await assert.rejects(apply('approve', approval, { ...selected, caseId: 'case-2' }), denial);
  assert.equal(signatureCalls, 0);
  assert.equal(state(), 'pending');

  duringVerification = () => { hasAccess = false; };
  await assert.rejects(apply('approve', approval), /Owner enrollment authorization unavailable/u);
  assert.equal(state(), 'pending');
  hasAccess = true;
  duringVerification = () => {};
  await assert.rejects(apply('approve', approval), denial);

  const approved = issue();
  assert.deepEqual(await apply('approve', approved), { runner: selected.runner, state: 'active' });
  await assert.rejects(apply('approve', approved), denial);
  assert.equal(state(), 'active');
  const revocation = issue('revoke');
  await assert.rejects(apply('approve', revocation), denial);
  assert.equal(state(), 'active');
  assert.deepEqual(await apply('revoke', revocation), { runner: selected.runner, state: 'revoked' });
  await assert.rejects(apply('revoke', revocation), denial);
  assert.equal(writer.prepare('SELECT counter FROM owner_passkey_credentials').get().counter, 3);
});

test('the store requires the verified queue handle and an independently enrolled owner', t => {
  const { store, db } = fixture(t, { seed: false });
  assert.throws(() => createOwnerPasskeyStore({ verifiedDb: ':memory:', queueId: target.queueId }), TypeError);
  assert.throws(() => createOwnerPasskeyStore({ verifiedDb: db, queueId: 'queue-2' }), /identity mismatch/u);
  assert.equal(store.issueForVerifiedCase(target), undefined);
  assert.equal(store.read({ ...target, challengeId: 'missing' }), undefined);
  assert.equal(db.prepare('SELECT count(*) AS total FROM owner_passkey_credentials').get().total, 0);
  assert.equal(db.prepare('SELECT count(*) AS total FROM owner_passkey_challenges').get().total, 0);
});

test('the existing verifier consumes a scoped challenge and writes the counter before returning proof', async t => {
  const { store, db, time } = fixture(t);
  const challenge = store.issueForVerifiedCase(target);
  const { origin, rpID, issuer, credentialId } = target;
  const verifier = createOwnerWebAuthnVerifier({
    origin, rpID, issuer, ownerCredentialIds: [credentialId], store, clock: () => time.now,
    async verifyAuthenticationResponse(options) {
      assert.equal(options.expectedChallenge, challenge.value);
      assert.equal(options.requireUserVerification, true);
      assert.deepEqual(options.credential, { id: credentialId, publicKey: Uint8Array.of(1, 2), counter: 0 });
      return {
        verified: true,
        authenticationInfo: { credentialID: credentialId, origin, rpID, userVerified: true, newCounter: 1 },
      };
    },
  });

  const input = { binding, challengeId: challenge.id, response: { id: credentialId } };
  const proof = await verifier.verify(input);
  assert.ok(proof);
  assert.equal(verifier.consumeProof({ ...proof }, binding, time.now), undefined);
  assert.equal(verifier.consumeProof(proof, { ...binding, issuer: 'foreign-owner' }, time.now), undefined);
  assert.equal(verifier.consumeProof(proof, { ...binding, fingerprint: otherFingerprint }, time.now), undefined);
  assert.equal(verifier.consumeProof(proof, { ...binding, action: 'revoke' }, time.now), undefined);
  assert.equal(verifier.consumeProof(proof, binding, time.now), challenge.expiresAt);
  assert.equal(verifier.consumeProof(proof, binding, time.now), undefined);
  assert.equal(await verifier.verify(input), undefined);
  assert.equal(db.prepare('SELECT counter FROM owner_passkey_credentials').get().counter, 1);
  assert.equal(db.prepare('SELECT state FROM runners').get().state, 'pending');
});

test('read and consume reject foreign scope, mismatched assertions, and a changed queue pin', t => {
  const { store, db } = fixture(t);
  db.exec(`
    INSERT INTO owner_passkey_credentials
      SELECT 'foreign-owner', origin, rp_id, credential_id, version, public_key, counter, active
      FROM owner_passkey_credentials
  `);
  const scope = { ...target, challengeId: store.issueForVerifiedCase(target).id };
  const request = assertion(store, scope, 1);
  assert.equal(store.isConsumedChallengeCurrent(scope), false);
  for (const [key, value] of Object.entries({
    issuer: 'foreign-owner', origin: 'https://foreign.example.test', rpID: 'foreign.test',
    credentialId: 'foreign-credential', action: 'revoke', caseId: 'case-2', queueId: 'queue-2',
    runner: 'runner-2', fingerprint: otherFingerprint, challengeId: 'missing',
  })) {
    const foreign = { ...scope, [key]: value };
    assert.equal(store.read(foreign), undefined, key);
    assert.equal(store.consume({ ...request, scope: foreign }), false, key);
  }
  for (const override of [
    { expectedChallenge: 'foreign-challenge' }, { expiresAt: request.expiresAt + 1 },
    { credentialVersion: 'v0' }, { counter: 1, newCounter: 2 }, { newCounter: 0x100000000 },
  ]) assert.equal(store.consume({ ...request, ...override }), false);

  db.prepare('UPDATE invitations SET expected_fingerprint = ?').run(otherFingerprint);
  assert.equal(store.issueForVerifiedCase(target), undefined);
  assert.equal(store.read(scope), undefined);
  assert.equal(store.consume(request), false);
  db.prepare('UPDATE invitations SET expected_fingerprint = ?').run(fingerprint);
  assert.equal(store.consume(request), true);
  assert.equal(store.isConsumedChallengeCurrent(scope), true);
  db.exec("UPDATE owner_passkey_credentials SET version = 'v2' WHERE issuer = 'owner-fixture'");
  assert.equal(store.isConsumedChallengeCurrent(scope), false);
});

test('consume uses its transaction clock and rejects expired, disabled and rotated credentials', t => {
  const { store, time, db } = fixture(t);
  const first = store.issueForVerifiedCase(target);
  const second = store.issueForVerifiedCase(target);
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.value, second.value);
  assert.match(first.value, /^[A-Za-z0-9_-]{43}$/u);
  const expired = assertion(store, { ...target, challengeId: first.id }, 1);
  time.now = first.expiresAt;
  assert.equal(store.read(expired.scope), undefined);
  assert.equal(store.consume(expired), false);

  const scope = { ...target, challengeId: store.issueForVerifiedCase(target).id };
  const request = assertion(store, scope, 1);
  db.exec('UPDATE owner_passkey_credentials SET active = 0');
  assert.equal(store.issueForVerifiedCase(target), undefined);
  assert.equal(store.read(scope), undefined);
  assert.equal(store.consume(request), false);
  db.exec("UPDATE owner_passkey_credentials SET active = 1, version = 'v2'");
  assert.equal(store.read(scope), undefined);
  assert.equal(store.consume(request), false);
  const current = { ...target, challengeId: store.issueForVerifiedCase(target).id };
  assert.equal(store.consume(assertion(store, current, 1)), true);
});

test('a failed counter write rolls back the challenge spend', t => {
  const { store, db } = fixture(t);
  const scope = { ...target, challengeId: store.issueForVerifiedCase(target).id };
  const request = assertion(store, scope, 1);
  db.exec(`
    CREATE TRIGGER reject_counter BEFORE UPDATE OF counter ON owner_passkey_credentials
    BEGIN
      SELECT RAISE(ABORT, 'fixture rejected counter');
    END;
  `);
  assert.throws(() => store.consume(request), /fixture rejected counter/u);
  assert.equal(store.read(scope).credential.counter, 0);
  db.exec('DROP TRIGGER reject_counter');
  assert.equal(store.consume(request), true);
});

test('competing SQLite connections serialize spending and reopen with durable state', () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-owner-passkey-'));
  const file = join(root, 'queue.sqlite');
  const handles = new Set();
  const open = (schema = '') => {
    const db = openDatabase(file, schema, { busyTimeout: 0 });
    handles.add(db);
    return db;
  };
  const close = db => {
    db.close();
    handles.delete(db);
  };
  const connect = db => createOwnerPasskeyStore({ verifiedDb: db, queueId: target.queueId, clock: () => 1000 });

  try {
    const firstDb = open(queueFixture);
    const first = connect(firstDb);
    firstDb.prepare('INSERT INTO owner_passkey_credentials VALUES (?, ?, ?, ?, ?, ?, 0, 1)')
      .run(target.issuer, target.origin, target.rpID, target.credentialId, 'v1', Uint8Array.of(1, 2));
    const secondDb = open();
    const second = connect(secondDb);
    const zeroScope = { ...target, challengeId: first.issueForVerifiedCase(target).id };
    const zero = assertion(first, zeroScope, 0);
    assert.deepEqual(assertion(second, zeroScope, 0), zero);

    secondDb.exec('BEGIN IMMEDIATE');
    try {
      assert.throws(() => first.consume(zero), /database is locked/u);
    } finally {
      secondDb.exec('ROLLBACK');
    }
    assert.equal(second.consume(zero), true);
    assert.equal(first.consume(zero), false);

    const winning = { ...target, challengeId: first.issueForVerifiedCase(target).id };
    const pending = { ...target, challengeId: first.issueForVerifiedCase(target).id };
    const stale = assertion(second, pending, 2);
    assert.equal(first.consume(assertion(first, winning, 1)), true);
    assert.equal(second.consume(stale), false);
    close(firstDb);
    close(secondDb);

    const reopened = connect(open());
    assert.equal(reopened.read(zeroScope), undefined);
    assert.equal(reopened.read(winning), undefined);
    assert.equal(reopened.consume(stale), false);
    assert.equal(reopened.read(pending).credential.counter, 1);
    assert.equal(reopened.consume(assertion(reopened, pending, 2)), true);
  } finally {
    for (const db of handles) db.close();
    rmSync(file, { force: true });
    rmdirSync(root);
  }
});
