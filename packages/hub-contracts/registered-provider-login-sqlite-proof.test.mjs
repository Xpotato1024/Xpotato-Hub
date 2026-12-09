import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  createProviderLoginProof, PROVIDER_LOGIN_FIXTURE_SCHEMA, PROVIDER_LOGIN_OPERATION, SYNTHETIC_PROVIDER,
} from './registered-provider-login-sqlite-proof.mjs';

const binding = {
  provider: SYNTHETIC_PROVIDER,
  runnerId: 'runner-01',
  endpointId: 'endpoint-01',
  executionProfileId: 'profile-01',
  enrolledFingerprint: 'a'.repeat(64),
  startupGeneration: 2,
};
const request = {
  ...binding,
  operation: PROVIDER_LOGIN_OPERATION,
  requestNonce: 'nonce-01',
  issuedAtMs: 10,
  expiresAtMs: 20,
};

function seed(db) {
  db.exec(PROVIDER_LOGIN_FIXTURE_SCHEMA);
  db.prepare(`
    INSERT INTO main.fixture_binding VALUES (
      1, $provider, $runnerId, $endpointId, $executionProfileId,
      $enrolledFingerprint, $startupGeneration, 'active', 10, 18
    )
  `).run(binding);
  db.prepare(`
    INSERT INTO main.fixture_issued VALUES (
      $requestNonce, $operation, $provider, $runnerId, $endpointId,
      $executionProfileId, $enrolledFingerprint, $startupGeneration, $issuedAtMs, $expiresAtMs
    )
  `).run(request);
}

function pending(db) {
  return db.prepare('SELECT count(*) AS count FROM main.fixture_issued').get().count;
}

test('consumes only the exact issued request and returns no authorization result', (t) => {
  t.mock.method(Date, 'now', () => 10);
  using db = new DatabaseSync(':memory:');
  seed(db);
  const proof = createProviderLoginProof(db);
  for (const [field, value] of Object.entries({
    provider: 'synthetic-extension',
    runnerId: 'runner-02',
    endpointId: 'endpoint-02',
    executionProfileId: 'profile-02',
    enrolledFingerprint: 'b'.repeat(64),
    startupGeneration: 1,
    operation: 'other-operation',
    requestNonce: 'nonce-02',
    issuedAtMs: 9,
    expiresAtMs: 21,
  })) {
    assert.equal(proof.consume({ ...request, [field]: value }), undefined);
    assert.equal(pending(db), 1, field);
  }
  assert.equal(proof.consume(request), undefined);
  assert.equal(pending(db), 0);
  assert.equal(proof.consume(request), undefined);
  assert.equal(pending(db), 0);
});

test('reads current authority and freshness on each attempt', (t) => {
  t.mock.method(Date, 'now', () => 12);
  using db = new DatabaseSync(':memory:');
  seed(db);
  const proof = createProviderLoginProof(db);
  for (const change of [
    "status = 'revoked'",
    'startupGeneration = 3',
    'observedAtMs = 9',
    'observedAtMs = 13',
    'validUntilMs = 12',
  ]) {
    db.exec(`UPDATE main.fixture_binding SET ${change}`);
    assert.equal(proof.consume(request), undefined);
    assert.equal(pending(db), 1, change);
    db.exec("UPDATE main.fixture_binding SET status = 'active', startupGeneration = 2, observedAtMs = 10, validUntilMs = 18");
  }
  db.exec('DELETE FROM main.fixture_binding');
  assert.equal(proof.consume(request), undefined);
  assert.equal(pending(db), 1);
});

test('rejects a request at expiration even with a fresh binding', (t) => {
  t.mock.method(Date, 'now', () => 20);
  using db = new DatabaseSync(':memory:');
  seed(db);
  db.exec('UPDATE main.fixture_binding SET observedAtMs = 20, validUntilMs = 25');
  const proof = createProviderLoginProof(db);
  assert.equal(proof.consume(request), undefined);
  assert.equal(pending(db), 1);
});

test('consumption persists after closing and reopening the fixture', (t) => {
  t.mock.method(Date, 'now', () => 12);
  const directory = mkdtempSync(join(tmpdir(), 'hub-provider-login-proof-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, 'fixture.sqlite');
  {
    using db = new DatabaseSync(path);
    seed(db);
    const proof = createProviderLoginProof(db);
    assert.equal(proof.consume(request), undefined);
    assert.equal(pending(db), 0);
  }
  using reopened = new DatabaseSync(path);
  assert.equal(createProviderLoginProof(reopened).consume(request), undefined);
  assert.equal(pending(reopened), 0);
});

test('requires a tagged fixture or an explicit in-memory database', () => {
  using unrelated = new DatabaseSync(':memory:');
  unrelated.exec('PRAGMA main.application_id = 123');
  assert.throws(() => createProviderLoginProof(unrelated), /dedicated provider-login proof fixture/);
  assert.equal(unrelated.prepare('PRAGMA main.application_id').get().application_id, 123);
  using empty = createProviderLoginProof(':memory:');
  assert.equal(empty.consume(request), undefined);
});
