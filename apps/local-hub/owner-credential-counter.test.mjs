import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOwnerCredentialCounter } from './owner-credential-counter.mjs';

const scope = Object.freeze({
  issuer: 'hub-owner',
  origin: 'https://hub.example.test',
  rpID: 'example.test',
  credentialId: 'b3duZXI',
});
const attempt = Object.freeze({ scope, credentialVersion: 'v1', counter: 7, newCounter: 8 });

function fixture(t, { allowDuplicates = false } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE main.owner_passkey_credentials (
      issuer TEXT NOT NULL, origin TEXT NOT NULL, rp_id TEXT NOT NULL,
      credential_id TEXT NOT NULL, version TEXT NOT NULL CHECK (length(version) > 0),
      public_key BLOB NOT NULL CHECK (length(public_key) > 0),
      counter INTEGER NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
      active INTEGER NOT NULL CHECK (active IN (0, 1))
      ${allowDuplicates ? '' : ', PRIMARY KEY (issuer, origin, rp_id, credential_id)'}
    ) STRICT
  `);
  return db;
}

function insert(db, { credentialId = scope.credentialId, version = 'v1', counter = 7, active = 1 } = {}) {
  db.prepare(`
    INSERT INTO main.owner_passkey_credentials
      (issuer, origin, rp_id, credential_id, version, public_key, counter, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(scope.issuer, scope.origin, scope.rpID, credentialId, version, Uint8Array.of(1), counter, active);
}

function counters(db) {
  return db.prepare('SELECT counter FROM main.owner_passkey_credentials ORDER BY counter')
    .all().map(row => row.counter);
}

test('commits exactly the selected counter and rejects a competing stale update', t => {
  const db = fixture(t);
  insert(db);
  insert(db, { credentialId: 'b3RoZXI' });
  const update = createOwnerCredentialCounter(db);
  const competingUpdate = createOwnerCredentialCounter(db);

  assert.equal(update(attempt), true);
  assert.equal(db.isTransaction, false);
  assert.equal(competingUpdate({ ...attempt, newCounter: 9 }), false);
  assert.equal(db.isTransaction, false);
  assert.deepEqual(counters(db), [7, 8]);
  const select = db.prepare('SELECT counter FROM main.owner_passkey_credentials WHERE credential_id = ?');
  assert.equal(select.get(scope.credentialId).counter, 8);
});

test('permits zero counters and enforces the unsigned 32-bit bounds', t => {
  const db = fixture(t);
  insert(db, { counter: 0 });
  const update = createOwnerCredentialCounter(db);

  assert.equal(update({ ...attempt, counter: 0, newCounter: 0 }), true);
  for (const invalid of [-1, 1.5, NaN, Infinity, 0x100000000, '1', 1n]) {
    assert.equal(update({ ...attempt, counter: 0, newCounter: invalid }), false);
    assert.equal(update({ ...attempt, counter: invalid, newCounter: 1 }), false);
  }
  assert.equal(update({ ...attempt, counter: 0, newCounter: 0xffffffff }), true);
  for (const newCounter of [0, 0xfffffffe, 0xffffffff, 0x100000000]) {
    assert.equal(update({ ...attempt, counter: 0xffffffff, newCounter }), false);
  }
  assert.deepEqual(counters(db), [0xffffffff]);
});

test('rejects mismatched scope, version, old counter, and revoked credentials', t => {
  const db = fixture(t);
  const revokedId = 'cmV2b2tlZA';
  insert(db);
  insert(db, { credentialId: revokedId, active: 0 });
  const update = createOwnerCredentialCounter(db);
  for (const changedScope of [
    { issuer: 'Hub-owner' },
    { origin: 'https://other.example.test' },
    { rpID: 'hub.example.test' },
    { credentialId: 'dW5rbm93bg' },
    { credentialId: revokedId },
    { origin: `${scope.origin}/` },
    { extra: true },
  ]) assert.equal(update({ ...attempt, scope: { ...scope, ...changedScope } }), false);
  assert.equal(update({ ...attempt, credentialVersion: 'V1' }), false);
  assert.equal(update({ ...attempt, counter: 6 }), false);
  assert.equal(update({ ...attempt, extra: true }), false);
  let getterCalled = false;
  assert.equal(update({ ...attempt, get scope() { getterCalled = true; return scope; } }), false);
  assert.equal(getterCalled, false);
  assert.deepEqual(counters(db), [7, 7]);
});

test('rejects duplicate scopes even when only one row meets the update conditions', t => {
  const db = fixture(t, { allowDuplicates: true });
  insert(db);
  insert(db, { version: 'v2', counter: 9, active: 0 });
  const update = createOwnerCredentialCounter(db);

  assert.equal(update(attempt), false);
  assert.deepEqual(counters(db), [7, 9]);
  insert(db);
  assert.equal(update(attempt), false);
  assert.deepEqual(counters(db), [7, 7, 9]);
  assert.equal(db.isTransaction, false);
});

test('rejects a caller transaction and leaves its writes for the caller to roll back', t => {
  const db = fixture(t);
  insert(db);
  const update = createOwnerCredentialCounter(db);
  db.exec('BEGIN');
  insert(db, { credentialId: 'b3RoZXI', counter: 3 });

  assert.equal(update(attempt), false);
  assert.equal(db.isTransaction, true);
  assert.deepEqual(counters(db), [3, 7]);
  db.exec('ROLLBACK');
  assert.deepEqual(counters(db), [7]);
  assert.equal(update(attempt), true);
  assert.equal(db.isTransaction, false);
  assert.deepEqual(counters(db), [8]);
});
