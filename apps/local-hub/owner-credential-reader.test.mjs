import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import * as readerModule from './owner-credential-reader.mjs';

const { createOwnerCredentialReader } = readerModule;
const scope = Object.freeze({
  issuer: 'hub-owner',
  origin: 'https://hub.example.test',
  rpID: 'example.test',
  credentialId: 'b3duZXI',
});
const publicKey = Uint8Array.of(1, 2, 3);

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.owner_passkey_credentials (
      issuer TEXT NOT NULL, origin TEXT NOT NULL, rp_id TEXT NOT NULL,
      credential_id TEXT NOT NULL, version TEXT NOT NULL CHECK (length(version) > 0),
      public_key BLOB NOT NULL CHECK (length(public_key) > 0),
      counter INTEGER NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      PRIMARY KEY (issuer, origin, rp_id, credential_id)
    ) STRICT;
  `);
  return db;
}

function insert(db, { credentialId = scope.credentialId, version = 'v1', key = publicKey, counter = 7, active = 1 } = {}) {
  db.prepare(`
    INSERT INTO main.owner_passkey_credentials
      (issuer, origin, rp_id, credential_id, version, public_key, counter, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    scope.issuer, scope.origin, scope.rpID, credentialId,
    version, key, counter, active,
  );
}

test('exports only a factory and requires a single supplied connection', t => {
  assert.deepEqual(Object.keys(readerModule), ['createOwnerCredentialReader']);
  assert.throws(() => createOwnerCredentialReader(), TypeError);
  assert.throws(() => createOwnerCredentialReader(':memory:'), TypeError);
  assert.throws(() => createOwnerCredentialReader(fixture(t), scope), TypeError);
});

test('requires exact scope and rejects inactive, unknown, or malformed selectors', t => {
  const db = fixture(t);
  insert(db);
  insert(db, { credentialId: 'aW5hY3RpdmU', active: 0 });
  const read = createOwnerCredentialReader(db);
  for (const invalid of [
    undefined, null, scope.credentialId, Object.create(scope),
    { ...scope, issuer: 'Hub-owner' },
    { ...scope, origin: 'https://other.example.test' },
    { ...scope, origin: `${scope.origin}/` },
    { ...scope, rpID: 'hub.example.test' },
    { ...scope, credentialId: 'dW5rbm93bg' },
    { ...scope, credentialId: 'aW5hY3RpdmU' },
    { ...scope, credentialId: 'b3duZXI=' },
    { ...scope, queueId: 'runner-queue' },
    { ...scope, get issuer() { throw new Error('Unexpected getter call'); } },
  ]) assert.equal(read(invalid), undefined);
  assert.equal(read(scope, scope), undefined);
});

test('denies malformed stored verifier inputs under the legacy schema', t => {
  const db = fixture(t);
  db.exec('PRAGMA ignore_check_constraints = ON');
  insert(db, { credentialId: 'a2V5', key: new Uint8Array() });
  insert(db, { credentialId: 'dmVyc2lvbg', version: '' });
  insert(db, { credentialId: 'Y291bnRlcg', counter: 9223372036854775807n });
  const read = createOwnerCredentialReader(db);
  for (const credentialId of ['a2V5', 'dmVyc2lvbg', 'Y291bnRlcg']) {
    assert.equal(read({ ...scope, credentialId }), undefined);
  }
});

test('denies an ambiguous scope even when only one matching row is active', t => {
  const db = fixture(t);
  insert(db);
  db.exec(`
    ALTER TABLE main.owner_passkey_credentials RENAME TO fixture_credentials;
    CREATE VIEW main.owner_passkey_credentials AS
      SELECT * FROM main.fixture_credentials
      UNION ALL
      SELECT issuer, origin, rp_id, credential_id, version, public_key, counter, 0 AS active
      FROM main.fixture_credentials;
  `);
  assert.equal(createOwnerCredentialReader(db)(scope), undefined);
});

test('returns only an immutable verifier snapshot from a query-only connection', t => {
  const db = fixture(t);
  insert(db, { counter: 0xffffffff });
  db.exec('PRAGMA query_only = ON; BEGIN');
  const snapshot = () => ({
    rows: db.prepare('SELECT * FROM main.owner_passkey_credentials').all(),
    schema: db.prepare('SELECT name, sql FROM main.sqlite_schema ORDER BY name').all(),
  });
  const before = snapshot();
  const read = createOwnerCredentialReader(db);
  const credential = read(scope);
  assert.deepEqual(credential, {
    id: scope.credentialId,
    version: 'v1', publicKey, counter: 0xffffffff,
  });
  assert.equal(Object.isFrozen(credential), true);
  credential.publicKey.fill(0);
  assert.deepEqual(credential.publicKey, publicKey);
  assert.deepEqual(read(scope), credential);
  assert.deepEqual(snapshot(), before);
  db.exec('ROLLBACK');
});
