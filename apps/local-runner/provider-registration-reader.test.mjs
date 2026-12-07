import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createProviderRegistrationReader } from './provider-registration-reader.mjs';
import { openHub } from './storage.mjs';

// Public certificate from the synthetic workspace-inventory fixture.
const certificate = Buffer.from([
  'MIIBoTCCAUegAwIBAgIUda1XOH4JctNLAnbIzNo8mQKewrkwCgYIKoZIzj0EAwIw',
  'JjEkMCIGA1UEAwwbd29ya3NwYWNlLWludmVudG9yeS1maXh0dXJlMB4XDTI2MTIw',
  'NjE0NDAwNloXDTI2MTIwNzE0NDAwNlowJjEkMCIGA1UEAwwbd29ya3NwYWNlLWlu',
  'dmVudG9yeS1maXh0dXJlMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEbxReK3fD',
  'ZaZ8p/gf62Y0RcMpX2mnC3lb5CoAYahtOyDq/XI3IivRLEIXdwit2Kvn8yrbTdK9',
  'zkixZ/bRL4QMqaNTMFEwHQYDVR0OBBYEFE04roKa762dp1TyxrLgThvWQ3bvMB8G',
  'A1UdIwQYMBaAFE04roKa762dp1TyxrLgThvWQ3bvMA8GA1UdEwEB/wQFMAMBAf8w',
  'CgYIKoZIzj0EAwIDSAAwRQIgbYOM9n+P3dzZ/4/RWkbG9pHedmyyyKi6PLi/+3l8',
  '4YICIQC7ltIubMxyzjMX9soMj/QgqSOW3rSOJsoyO3d0fUgo9g==',
].join(''), 'base64');
const cert = new X509Certificate(certificate);
const runner = 'fixture-runner';
const peer = { fingerprint: cert.fingerprint256, validFrom: Date.parse(cert.validFrom), validTo: Date.parse(cert.validTo) };
const key = { runner, fingerprint: peer.fingerprint };
const active = { ...key, state: 'active' };
const otherFingerprint = 'AA:'.repeat(31) + 'AA';
const root = process.env.HUB_PILOT_TEST_ROOT;
const diskFixture = { skip: !root && 'set HUB_PILOT_TEST_ROOT to a registered disposable root' };

function fixture(t) {
  assert.ok(isAbsolute(root));
  const dir = mkdtempSync(join(realpathSync.native(root), 'provider-registration-'));
  let connection;
  t.after(() => {
    connection?.close();
    rmSync(dir, { recursive: true });
  });
  const dbPath = join(dir, 'hub.sqlite');
  let now = peer.validFrom;
  const clock = () => now;
  const options = { dbPath, ...key, certificate };
  return { dir, dbPath, options, clock, setTime: value => { now = value; }, keepOpen: db => { connection = db; } };
}

test('invalid pinned launch inputs leave the registration reader unavailable', () => {
  assert.equal(createProviderRegistrationReader(), null);
  assert.equal(createProviderRegistrationReader({ ...key, certificate, dbPath: ':memory:' }), null);
});

test('the same reader sees approval and revocation from Hub storage and only exposes active identity', diskFixture, t => {
  const { dbPath, options, clock, keepOpen } = fixture(t);
  const hub = openHub(dbPath, clock);
  keepOpen(hub);
  const read = createProviderRegistrationReader(options, { clock });
  assert.equal(read(key), null);
  const { token } = hub.invite(runner);
  hub.join(peer, token);
  assert.equal(hub.status(peer).state, 'pending');
  assert.equal(read(key), null);
  hub.approve(runner, peer.fingerprint);
  assert.equal(hub.status(peer).state, 'active');
  const before = readFileSync(dbPath);
  assert.deepEqual(read(key), active);
  assert.equal(read({ ...key, runner: 'other-runner' }), null);
  assert.equal(read({ ...key, fingerprint: otherFingerprint }), null);
  assert.deepEqual(readFileSync(dbPath), before);
  assert.equal(existsSync(dbPath + '-journal'), false);
  hub.revoke(runner);
  assert.equal(read(key), null);
});

test('live reads enforce the certificate window, stored expiry, and both pinned identifiers', diskFixture, t => {
  const { dbPath, options, clock, setTime, keepOpen } = fixture(t);
  const hub = openHub(dbPath, clock);
  try {
    hub.join(peer, hub.invite(runner).token);
    hub.approve(runner, peer.fingerprint);
  } finally {
    hub.close();
  }
  assert.equal(createProviderRegistrationReader({ ...options, certificate: 'invalid PEM' }), null);
  assert.equal(createProviderRegistrationReader({ ...options, fingerprint: otherFingerprint }), null);
  const read = createProviderRegistrationReader(options, { clock });
  for (const [now, expected] of [[peer.validFrom - 1, null], [peer.validTo - 1, active], [peer.validTo, null], [NaN, null]]) {
    setTime(now);
    assert.deepEqual(read(key), expected);
  }
  const db = new DatabaseSync(dbPath);
  keepOpen(db);
  const setExpiry = db.prepare('UPDATE runners SET cert_until = ? WHERE runner = ?');
  // A longer stored expiry cannot extend the pinned certificate's validity.
  setExpiry.run(peer.validTo + 60_000, runner);
  setTime(peer.validTo);
  assert.equal(read(key), null);
  const earlyExpiry = peer.validFrom + 60_000;
  setExpiry.run(earlyExpiry, runner);
  setTime(earlyExpiry - 1);
  assert.deepEqual(read(key), active);
  setTime(earlyExpiry);
  assert.equal(read(key), null);
  setTime(earlyExpiry - 1);
  db.prepare('UPDATE runners SET fingerprint = ? WHERE runner = ?').run(otherFingerprint, runner);
  assert.equal(read(key), null);
  db.exec('PRAGMA foreign_keys = OFF');
  for (const table of ['invitations', 'runners']) {
    db.prepare(`UPDATE ${table} SET runner = ? WHERE runner = ?`).run('other-runner', runner);
  }
  db.prepare('UPDATE runners SET fingerprint = ?').run(peer.fingerprint);
  assert.equal(read(key), null);
});

test('unavailable, replaced, aliased, and WAL queue paths fail closed', diskFixture, t => {
  const { dir, dbPath, options, clock } = fixture(t);
  assert.equal(createProviderRegistrationReader(options, { clock }), null);
  assert.equal(existsSync(dbPath), false);
  const hub = openHub(dbPath, clock);
  try {
    hub.join(peer, hub.invite(runner).token);
    hub.approve(runner, peer.fingerprint);
  } finally {
    hub.close();
  }
  const read = createProviderRegistrationReader(options, { clock });
  assert.deepEqual(read(key), active);
  const alias = join(dir, 'alias.sqlite');
  linkSync(dbPath, alias);
  assert.equal(read(key), null);
  assert.equal(createProviderRegistrationReader({ ...options, dbPath: alias }, { clock }), null);
  rmSync(alias);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE; UPDATE runners SET state = 'revoked';");
    assert.equal(read(key), null);
    db.exec('ROLLBACK');
    assert.deepEqual(read(key), active);
    db.exec('PRAGMA journal_mode = WAL');
  } finally {
    db.close();
  }
  assert.equal(read(key), null);
  assert.equal(existsSync(dbPath + '-wal'), false);
  assert.equal(existsSync(dbPath + '-shm'), false);
  const previous = join(dir, 'old.sqlite');
  renameSync(dbPath, previous);
  assert.equal(read(key), null);
  const replacement = openHub(dbPath, clock);
  try {
    replacement.join(peer, replacement.invite(runner).token);
    replacement.approve(runner, peer.fingerprint);
  } finally {
    replacement.close();
  }
  assert.equal(read(key), null);
  assert.deepEqual(createProviderRegistrationReader(options, { clock })(key), active);
});
