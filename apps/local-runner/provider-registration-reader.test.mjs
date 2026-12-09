import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeWindowsProviderTarget, sumBrief } from './protocol.mjs';
import { createProviderRegistrationReader, createRunnerObservationRegistrationReader,
  createWindowsProviderTargetReader } from './provider-registration-reader.mjs';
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
const endpointId = 'fixture:endpoint';
const profileId = 'fixture.profile';
const bindingArgs = [runner, peer.fingerprint, endpointId, profileId];
const boundTarget = { runnerId: runner, endpointId, profileId, certificateFingerprint: peer.fingerprint };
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

test('owner-bound invitations reject other peers before recording pending enrollment', t => {
  const hub = openHub(':memory:', () => peer.validFrom);
  t.after(() => hub.close());
  for (const fingerprint of [null, 42, '', ' AA', peer.fingerprint.replaceAll(':', ''), peer.fingerprint + '\n']) {
    assert.throws(() => hub.invite(runner, fingerprint), { status: 400 });
  }

  const { token } = hub.invite(runner, peer.fingerprint.toLowerCase());
  assert.throws(() => hub.join(peer, 'invalid-token'), { status: 403 });
  const wrongPeer = { ...peer, fingerprint: otherFingerprint };
  for (const identity of [undefined, wrongPeer, { ...peer, fingerprint: '' },
    { ...peer, validFrom: peer.validFrom + 1 }, { ...peer, validTo: peer.validFrom }, { ...peer, validTo: NaN }]) {
    assert.throws(() => hub.join(identity, token), { status: 403 });
  }
  assert.deepEqual(hub.inspect().runners, []);
  const pending = hub.join(peer, token);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.fingerprint, peer.fingerprint);
  assert.deepEqual(hub.join(peer, token), pending);
  assert.throws(() => hub.join(wrongPeer, token), { status: 403 });
  assert.throws(() => hub.claim(peer), { status: 403 });
  hub.revoke(runner);
  assert.throws(() => hub.join(peer, token), { status: 403 });
  assert.throws(() => hub.approve(runner, peer.fingerprint), { status: 409 });
});

test('expired owner-bound invitations reject first joins and pending retries', t => {
  let now = peer.validFrom;
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  const unused = hub.invite('unused-runner', otherFingerprint);
  const pending = hub.invite(runner, peer.fingerprint);
  hub.join(peer, pending.token);
  now = pending.expiresAt;
  assert.throws(() => hub.join(peer, pending.token), { status: 403 });
  assert.throws(() => hub.approve(runner, peer.fingerprint), { status: 409 });
  const unusedPeer = { ...peer, fingerprint: otherFingerprint };
  // Use an otherwise eligible certificate so the deadline is the deciding condition.
  assert.throws(() => hub.join(unusedPeer, unused.token), { status: 403 });
  assert.deepEqual(hub.inspect().runners.map(row => row.runner), [runner]);
});

test('owner enrollment requires current independent proof for the exact queue, Runner and pin', t => {
  let now = peer.validFrom;
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  const { token, expiresAt } = hub.invite(runner, peer.fingerprint);
  const pending = hub.join(peer, token);
  const owner = {};
  const binding = { queueId: hub.correctionQueueId(), ...key, expiresAt: peer.validTo };
  const verified = { ...binding, peer };
  let proof = verified;
  let ownerAction = 'approve';
  const service = hub.createOwnerEnrollmentService((context, selection) =>
    context === owner && selection.action === ownerAction ? proof : null);
  const approve = () => service.approve(owner, runner, peer.fingerprint);
  const revoke = () => service.revoke(owner, runner, peer.fingerprint);

  assert.throws(() => hub.createOwnerEnrollmentService().approve(owner, runner, peer.fingerprint), { status: 403 });
  assert.throws(() => hub.createOwnerEnrollmentService(() => { throw new Error('unavailable'); })
    .approve(owner, runner, peer.fingerprint), { status: 403, message: 'Owner enrollment authorization unavailable' });
  assert.throws(() => service.approve({}, runner, peer.fingerprint), { status: 403 });
  for (const invalid of [
    null, { ...verified, queueId: 'different-queue' }, { ...verified, runner: 'other-runner' },
    { ...verified, fingerprint: otherFingerprint }, { ...verified, expiresAt: now },
    { ...verified, peer: undefined }, { ...verified, peer: { ...peer, fingerprint: otherFingerprint } },
    { ...verified, peer: { ...peer, validFrom: now + 1 } }, { ...verified, peer: { ...peer, validTo: now } },
  ]) {
    proof = invalid;
    assert.throws(approve, { status: 403 });
    assert.deepEqual(hub.status(peer), pending);
  }

  proof = verified;
  assert.throws(revoke, { status: 403 });
  assert.throws(() => hub.approve(runner, peer.fingerprint), { status: 409 });
  assert.equal(hub.status(peer).state, 'pending');
  assert.deepEqual(hub.status(peer), pending);
  assert.deepEqual(approve(), { runner, state: 'active' });
  assert.equal(hub.join(peer, token).state, 'active');
  assert.throws(approve, { status: 409 });

  ownerAction = 'revoke';
  proof = null;
  assert.throws(revoke, { status: 403 });
  assert.equal(hub.status(peer).state, 'active');
  proof = binding;
  now = expiresAt;
  assert.deepEqual(revoke(), { runner, state: 'revoked' });
  assert.deepEqual(revoke(), { runner, state: 'revoked' });
  assert.throws(() => hub.join(peer, token), { status: 403 });
  ownerAction = 'approve';
  proof = verified;
  assert.throws(approve, { status: 409 });
});

test('owner enrollment checks pending expiry and the stored pin', t => {
  let now = peer.validFrom;
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  const proof = { queueId: hub.correctionQueueId(), ...key, expiresAt: peer.validTo, peer };
  const service = hub.createOwnerEnrollmentService(() => proof);
  const { token, expiresAt } = hub.invite(runner, otherFingerprint);
  hub.join({ ...peer, fingerprint: otherFingerprint }, token);
  assert.throws(() => service.approve({}, runner, peer.fingerprint), { status: 409 });
  assert.throws(() => service.revoke({}, runner, peer.fingerprint), { status: 409 });

  const secondRunner = 'second-runner';
  const invitation = hub.invite(secondRunner, peer.fingerprint);
  hub.join(peer, invitation.token);
  proof.runner = secondRunner;
  now = expiresAt;
  assert.throws(() => service.approve({}, secondRunner, peer.fingerprint), { status: 409 });
  assert.equal(hub.inspect().runners.find(row => row.runner === secondRunner).state, 'pending');
});

test('an old on-disk queue preserves legacy invitations and persists new bindings across reopen', diskFixture, t => {
  const { dbPath, clock, keepOpen } = fixture(t);
  const original = openHub(dbPath, clock);
  const queueId = original.correctionQueueId();
  original.close();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('ALTER TABLE invitations DROP COLUMN expected_fingerprint');
  } finally {
    db.close();
  }

  const oldQueue = openHub(dbPath, clock, { existing: true });
  let legacyInvitation;
  try {
    assert.throws(() => oldQueue.invite(runner, peer.fingerprint), { status: 503 });
    legacyInvitation = oldQueue.invite('legacy-runner');
    const legacyPeer = { ...peer, fingerprint: otherFingerprint };
    oldQueue.join(legacyPeer, legacyInvitation.token);
    const owner = oldQueue.createOwnerEnrollmentService(() => ({
      queueId, runner: 'legacy-runner', fingerprint: otherFingerprint, expiresAt: peer.validTo, peer: legacyPeer,
    }));
    assert.throws(() => owner.approve({}, 'legacy-runner', otherFingerprint), { status: 409 });
    assert.throws(() => owner.revoke({}, 'legacy-runner', otherFingerprint), { status: 409 });
    assert.equal(oldQueue.status(legacyPeer).state, 'pending');
  } finally {
    oldQueue.close();
  }

  const before = readFileSync(dbPath);
  const reader = openHub(dbPath, clock, { existing: true, readOnly: true });
  try {
    assert.equal(reader.correctionQueueId(), queueId);
  } finally {
    reader.close();
  }
  assert.deepEqual(readFileSync(dbPath), before);

  const migrated = openHub(dbPath, clock);
  let boundInvitation;
  try {
    boundInvitation = migrated.invite(runner, peer.fingerprint);
  } finally {
    migrated.close();
  }

  const reopened = openHub(dbPath, clock);
  keepOpen(reopened);
  assert.equal(reopened.correctionQueueId(), queueId);
  const wrongPeer = { ...peer, fingerprint: otherFingerprint };
  assert.throws(() => reopened.join(wrongPeer, boundInvitation.token), { status: 403 });
  assert.deepEqual(reopened.inspect().runners.map(row => row.runner), ['legacy-runner']);
  assert.equal(reopened.join(wrongPeer, legacyInvitation.token).state, 'pending');
  assert.equal(reopened.join(peer, boundInvitation.token).state, 'pending');
  const competing = new DatabaseSync(dbPath);
  try {
    competing.exec('PRAGMA busy_timeout = 0');
    const setPin = competing.prepare('UPDATE invitations SET expected_fingerprint = ? WHERE runner = ?');
    let targetBinding;
    const owner = reopened.createOwnerEnrollmentService((context, { runner: selected }) => {
      assert.throws(() => competing.exec('BEGIN IMMEDIATE'), /database is locked/u);
      return selected === runner
        ? { queueId, ...key, expiresAt: peer.validTo, peer, targetBinding }
        : { queueId, runner: 'legacy-runner', fingerprint: otherFingerprint, expiresAt: peer.validTo, peer: wrongPeer };
    });
    assert.throws(() => owner.approve({}, 'legacy-runner', otherFingerprint), { status: 409 });
    assert.throws(() => owner.revoke({}, 'legacy-runner', otherFingerprint), { status: 409 });
    assert.equal(reopened.approve('legacy-runner', otherFingerprint).state, 'active');
    assert.equal(reopened.revoke('legacy-runner').state, 'revoked');
    setPin.run(otherFingerprint, runner);
    assert.throws(() => owner.approve({}, runner, peer.fingerprint), { status: 409 });
    assert.throws(() => owner.revoke({}, runner, peer.fingerprint), { status: 409 });
    setPin.run(peer.fingerprint, runner);
    assert.deepEqual(owner.approve({}, runner, peer.fingerprint), { runner, state: 'active' });
    reopened.bindWindowsProviderTarget(...bindingArgs);
    assert.throws(() => owner.revoke({}, runner, peer.fingerprint), { status: 409 });
    targetBinding = encodeWindowsProviderTarget(peer.fingerprint, endpointId, profileId);
    assert.deepEqual(owner.revoke({}, runner, peer.fingerprint), { runner, state: 'revoked' });
  } finally {
    competing.close();
  }
});

test('binding requires an active exact enrollment and cannot change the approved target', t => {
  let now = peer.validFrom;
  const hub = openHub(':memory:', () => now);
  t.after(() => hub.close());
  const bind = (...args) => hub.bindWindowsProviderTarget(...args);
  assert.throws(() => bind(...bindingArgs), { status: 409 });
  const { token } = hub.invite(runner);
  const pending = hub.join(peer, token);
  assert.equal(pending.state, 'pending');
  const snapshot = (fingerprint = peer.fingerprint, selector) =>
    hub.readWindowsProviderEnrollmentSnapshot(runner, fingerprint, selector);
  assert.deepEqual(snapshot(), { schemaVersion: 1, state: 'pending', loginReady: false });
  assert.equal(snapshot(peer.fingerprint, boundTarget), null);
  assert.equal(hub.readWindowsProviderEnrollmentForDisplay(runner, peer.fingerprint, boundTarget), null);
  assert.throws(() => bind(...bindingArgs), { status: 409 });
  const approved = hub.approve(runner, peer.fingerprint);
  assert.throws(() => bind(runner, otherFingerprint, endpointId, profileId), { status: 409 });
  for (const tag of ['C:\\fixture\\runner.exe', '../config', 'test profile', 'test\n', '']) {
    assert.throws(() => bind(runner, peer.fingerprint, tag, profileId), { status: 400 });
  }
  assert.deepEqual(hub.status(peer), approved);
  assert.deepEqual(bind(...bindingArgs), boundTarget);
  assert.deepEqual(bind(...bindingArgs), boundTarget);
  const display = () => hub.readWindowsProviderEnrollmentForDisplay(runner, peer.fingerprint, boundTarget);
  assert.equal(display(), 'active');
  assert.deepEqual(snapshot(peer.fingerprint, boundTarget), { schemaVersion: 1, state: 'active', loginReady: false });
  assert.equal(snapshot(otherFingerprint, boundTarget), null);
  for (const mismatch of [
    { runnerId: 'other-runner' }, { endpointId: 'other-endpoint' }, { profileId: 'other-profile' },
  ]) assert.equal(snapshot(peer.fingerprint, { ...boundTarget, ...mismatch }), null);
  assert.throws(() => bind(runner, peer.fingerprint, 'other-endpoint', profileId), { status: 409 });
  assert.throws(() => bind(runner, peer.fingerprint, endpointId, 'other-profile'), { status: 409 });
  assert.deepEqual(hub.join(peer, token), approved);
  assert.deepEqual(hub.dispatch(runner, 'fixture-work', sumBrief('1, 2')), { runner, workId: 'fixture-work' });
  now = peer.validTo;
  assert.equal(display(), 'expired');
  assert.equal(snapshot(peer.fingerprint, boundTarget)?.state, 'expired');
  assert.throws(() => bind(...bindingArgs), { status: 409 });
  now = peer.validTo - 1;
  hub.revoke(runner);
  assert.equal(display(), 'revoked');
  assert.equal(snapshot(peer.fingerprint, boundTarget)?.state, 'revoked');
  assert.throws(() => bind(...bindingArgs), { status: 409 });
});

test('the local admin CLI migrates a legacy queue and the cold reader rechecks the same row', diskFixture, t => {
  const { dir, dbPath, options, clock, setTime } = fixture(t);
  const hub = openHub(dbPath, clock);
  try {
    hub.join(peer, hub.invite(runner).token);
    hub.approve(runner, peer.fingerprint);
  } finally {
    hub.close();
  }
  const editQueue = sql => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  // Recreate the old shape. The CLI uses wall time while the public fixture
  // certificate is intentionally checked with its own synthetic clock.
  editQueue(`ALTER TABLE runners DROP COLUMN windows_provider_target;
    UPDATE runners SET cert_until = ${Date.now() + 60 * 60 * 1000};`);
  const checkSnapshot = expected => {
    const before = readFileSync(dbPath);
    const queue = openHub(dbPath, clock, { existing: true, readOnly: true });
    try {
      assert.deepEqual(queue.readWindowsProviderEnrollmentSnapshot(runner, peer.fingerprint),
        { schemaVersion: 1, state: 'active', loginReady: false });
      assert.deepEqual(queue.readWindowsProviderEnrollmentSnapshot(runner, peer.fingerprint, boundTarget), expected);
    } finally {
      queue.close();
    }
    assert.deepEqual(readFileSync(dbPath), before);
  };
  checkSnapshot(null);
  const read = createWindowsProviderTargetReader({ ...options, endpointId, profileId }, { clock });
  const legacy = createProviderRegistrationReader(options, { clock });
  assert.deepEqual(legacy(key), active);
  assert.equal(read(), null);
  assert.equal(createWindowsProviderTargetReader({ ...options, endpointId, profileId, certificate: undefined }), null);
  const cli = (path, ...args) => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./hub.mjs', import.meta.url)), path, ...args],
      { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    return result;
  };
  const bind = (path, ...args) => cli(path, 'bind-windows-provider-target', ...args);
  const wrongPath = join(dir, 'other.sqlite');
  openHub(wrongPath, clock).close();
  assert.equal(bind(wrongPath, ...bindingArgs).status, 1);
  assert.equal(bind(dbPath, runner, otherFingerprint, endpointId, profileId).status, 1);
  assert.equal(read(), null);
  for (let retry = 0; retry < 2; retry++) {
    const result = bind(dbPath, ...bindingArgs);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), boundTarget);
  }
  checkSnapshot({ schemaVersion: 1, state: 'active', loginReady: false });
  assert.equal(bind(dbPath, runner, peer.fingerprint, endpointId, 'other-profile').status, 1);
  assert.equal(bind(dbPath, ...bindingArgs, 'unexpected.exe').status, 1);
  const before = readFileSync(dbPath);
  assert.deepEqual(read(), boundTarget);
  assert.deepEqual(legacy(key), active);
  for (const mismatch of [{ endpointId: 'other' }, { profileId: 'other' }, { dbPath: wrongPath }]) {
    assert.equal(createWindowsProviderTargetReader({ ...options, endpointId, profileId, ...mismatch }, { clock })(), null);
  }
  assert.deepEqual(readFileSync(dbPath), before);
  for (const suffix of ['-journal', '-wal', '-shm']) assert.equal(existsSync(dbPath + suffix), false);
  setTime(peer.validTo);
  assert.equal(read(), null);
  setTime(peer.validFrom);
  editQueue(`UPDATE runners SET fingerprint = '${otherFingerprint}';`);
  assert.equal(read(), null);
  assert.equal(bind(dbPath, runner, otherFingerprint, endpointId, profileId).status, 1);
  editQueue(`UPDATE runners SET fingerprint = '${peer.fingerprint}';`);
  assert.equal(cli(dbPath, 'revoke', runner).status, 0);
  assert.equal(read(), null);
  assert.equal(bind(dbPath, ...bindingArgs).status, 1);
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

test('observation registration pins the exact live queue ID and Windows enrollment tuple', diskFixture, t => {
  const { dbPath, options, clock, keepOpen } = fixture(t);
  const hub = openHub(dbPath, clock);
  keepOpen(hub);
  const queueId = hub.correctionQueueId();
  const pins = { ...options, queueId, endpointId, profileId };
  const read = createRunnerObservationRegistrationReader(pins, { clock });
  hub.join(peer, hub.invite(runner).token);
  hub.approve(runner, peer.fingerprint);
  assert.equal(read(key), null);
  hub.bindWindowsProviderTarget(...bindingArgs);
  assert.deepEqual(read(key), active);
  for (const mismatch of [
    { queueId: '12345678-1234-4234-8234-123456789abc' },
    { endpointId: 'other-endpoint' }, { profileId: 'other-profile' },
  ]) assert.equal(createRunnerObservationRegistrationReader({ ...pins, ...mismatch }, { clock })(key), null);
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
