import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../local-runner/sqlite.mjs';
import { createOwnerPasskeyStore } from './owner-passkey-store.mjs';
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

function fixture(t, { seed = true, db = openDatabase(':memory:', queueFixture) } = {}) {
  t.after(() => db.close());
  const time = { now: 1000 };
  const store = createOwnerPasskeyStore({ verifiedDb: db, queueId: target.queueId, clock: () => time.now });
  if (seed) {
    db.prepare(`
      INSERT INTO owner_passkey_credentials
        (issuer, origin, rp_id, credential_id, version, public_key, counter, active)
      VALUES (?, ?, ?, ?, 'v1', ?, 0, 1)
    `).run(target.issuer, target.origin, target.rpID, target.credentialId, Uint8Array.of(1, 2));
  }
  return { store, time, db };
}

function assertion(store, scope, newCounter) {
  const { challenge, credential } = store.read(scope);
  return {
    scope, expectedChallenge: challenge.value, expiresAt: challenge.expiresAt,
    credentialVersion: credential.version, counter: credential.counter, newCounter,
  };
}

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
