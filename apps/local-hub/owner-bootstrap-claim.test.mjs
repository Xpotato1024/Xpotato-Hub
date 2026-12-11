import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOwnerBootstrapClaimStore, ownerBootstrapClaimSchema } from './owner-bootstrap-claim.mjs';
import { acquireOwnerStoreLock } from './owner-store-lock.mjs';
import { createProtectedOwnerServices } from './protected-owner-services.mjs';

const scope = Object.freeze({
  issuer: 'hub-owner',
  origin: 'https://hub.example.test',
  rpID: 'example.test',
});
const credential = { id: 'b3duZXI', version: 'v1', publicKey: Uint8Array.of(1, 2, 3), counter: 7 };
const consent = () => true;
const persist = insert => insert(credential);
const fakeClaim = Buffer.alloc(32).toString('base64url');

test('protected composition rejects mismatched session scope without reserving the lock', async t => {
  for (const mismatch of [
    { origin: 'https://other.example.test' },
    { rpID: 'hub.example.test' },
    { issuer: 'other-issuer' },
  ]) {
    await t.test(Object.keys(mismatch)[0], t => {
      const { db, ownerStoreLock } = fixture(t);
      let consentChecks = 0;
      const sessionConfiguration = {
        ...scope, credentialId: credential.id, verifyIngress: () => undefined,
        readOwnerCredential: () => undefined, updateOwnerCounter: () => true,
      };
      const bootstrap = { ownerStoreLock, deployment: scope, monotonicNow: () => 100,
        consumeVerifiedConsent: () => { consentChecks++; return true; } };
      const mount = configuration => createProtectedOwnerServices({
        sessionConfiguration: configuration, resolveOwnerRequest: () => undefined, bootstrap,
      });
      assert.throws(() => mount({ ...sessionConfiguration, ...mismatch }), TypeError);
      assert.equal(consentChecks, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_bootstrap_claims').get().n, 0);
      const services = mount(sessionConfiguration);
      t.after(() => services.stopOwnerSessions());
      assert.match(services.issueBootstrap({}), /^[A-Za-z0-9_-]{43}$/u);
      assert.equal(consentChecks, 1);
    });
  }
});

function fixture(t, { provision = true } = {}) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'owner-bootstrap-claim-'));
  const credentialPath = join(directory, 'credentials.sqlite');
  const sidecarPath = join(directory, 'owner-store.sqlite');
  const cleanup = [];

  t.after(() => {
    try {
      for (const close of cleanup.reverse()) close();
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  function open(initialize = false) {
    let db;
    let sidecar;
    let ownerStoreLock;
    function close() {
      try {
        if (ownerStoreLock) ownerStoreLock.close();
        else if (sidecar?.isOpen) sidecar.close();
      } finally {
        if (db?.isOpen) db.close();
      }
    }
    cleanup.push(close);

    db = new DatabaseSync(credentialPath, {});
    if (initialize) {
      db.exec(`
        CREATE TABLE main.owner_passkey_credentials (
          issuer TEXT NOT NULL, origin TEXT NOT NULL, rp_id TEXT NOT NULL,
          credential_id TEXT NOT NULL, version TEXT NOT NULL CHECK (length(version) > 0),
          public_key BLOB NOT NULL CHECK (length(public_key) > 0),
          counter INTEGER NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
          active INTEGER NOT NULL CHECK (active IN (0, 1)),
          PRIMARY KEY (issuer, origin, rp_id, credential_id)
        ) STRICT;
      `);
      if (provision) db.exec(ownerBootstrapClaimSchema);
    }

    sidecar = new DatabaseSync(sidecarPath, {});
    sidecar.exec('PRAGMA busy_timeout = 0');
    ownerStoreLock = acquireOwnerStoreLock(db, sidecar, sidecarPath);
    assert.ok(ownerStoreLock);
    return { db, sidecar, ownerStoreLock, close };
  }

  return { ...open(true), credentialPath, sidecarPath, reopen: () => open() };
}

function insertOwner(db, { issuer, origin, rpID } = scope) {
  db.prepare(`
    INSERT INTO main.owner_passkey_credentials
      (issuer, origin, rp_id, credential_id, version, public_key, counter, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0)
  `).run(issuer, origin, rpID, credential.id, credential.version, credential.publicKey, credential.counter);
}

test('requires an owner store lock, canonical deployment configuration, and explicit synchronous consent', t => {
  const { db, ownerStoreLock } = fixture(t);
  assert.throws(() => createOwnerBootstrapClaimStore(null, scope, consent), TypeError);
  assert.throws(() => createOwnerBootstrapClaimStore(db, scope, consent), TypeError);
  assert.throws(() => createOwnerBootstrapClaimStore(ownerStoreLock, scope), TypeError);
  assert.throws(() => createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent, 0), TypeError);
  for (const deployment of [
    { ...scope, issuer: 'Hub-owner' },
    { ...scope, origin: 'http://hub.example.test' },
    { ...scope, origin: 'https://HUB.example.test' },
    { ...scope, origin: 'https://hub.example.test:443' },
    { ...scope, origin: 'https://user@hub.example.test' },
    { ...scope, origin: scope.origin + '/' },
    { ...scope, origin: 'https://notexample.test' },
    { ...scope, origin: 'https://127.0.0.1', rpID: '127.0.0.1' },
    { ...scope, rpID: 'EXAMPLE.test' },
    { ...scope, rpID: 'test' },
    { ...scope, get origin() { assert.fail('read accessor'); } },
    { ...scope, authorized: true },
  ]) assert.throws(() => createOwnerBootstrapClaimStore(ownerStoreLock, deployment, consent), TypeError);

  let verify;
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, () => verify());
  for (verify of [
    () => false, () => 1, () => ({ authorized: true }), async () => true,
    async () => { throw new Error('consent unavailable'); },
    () => { throw new Error('consent unavailable'); },
  ]) assert.equal(store.issue(), undefined);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_bootstrap_claims').get().n, 0);
});

test('rejects forged and inactive owner store locks', t => {
  const { db, ownerStoreLock } = fixture(t);
  const forged = { requireDatabase: () => db, close() {} };
  assert.throws(() => createOwnerBootstrapClaimStore(forged, scope, consent), TypeError);
  assert.throws(() => createOwnerBootstrapClaimStore({ ...ownerStoreLock }, scope, consent), TypeError);
  ownerStoreLock.close();
  assert.throws(() => createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent), {
    code: 'ERR_OWNER_STORE_LOCK',
  });
});

test('a second store on the same lock cannot overwrite a live claim', t => {
  const { db, ownerStoreLock } = fixture(t);
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent);
  const secret = store.issue();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  const claim = db.prepare('SELECT * FROM main.owner_bootstrap_claims');
  const before = claim.get();

  for (const deployment of [scope, { ...scope, origin: 'https://other.example.test' }]) {
    assert.throws(() => createOwnerBootstrapClaimStore(ownerStoreLock, deployment, consent), TypeError);
  }
  assert.deepEqual(claim.get(), before);
  assert.equal(store.consume(secret, scope, persist), true);
});

test('issues one digest and consumes only for the exact recipient', t => {
  const { db, ownerStoreLock } = fixture(t);
  const deployment = { ...scope };
  let consentScope;
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, deployment, authorizedScope => {
    consentScope = authorizedScope;
    return true;
  });
  deployment.origin = 'https://other.example.test';
  assert.equal(store.consume(fakeClaim, scope, persist), false);
  const secret = store.issue();
  assert.deepEqual(consentScope, scope);
  assert.ok(Object.isFrozen(consentScope));
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  const claim = db.prepare(`
    SELECT issuer, origin, rp_id, digest, expires_at FROM main.owner_bootstrap_claims
  `).get();
  assert.deepEqual({ ...claim }, {
    issuer: scope.issuer, origin: scope.origin, rp_id: scope.rpID,
    digest: Uint8Array.from(createHash('sha256').update(secret, 'ascii').digest()),
    expires_at: claim.expires_at,
  });
  assert.ok(Number.isSafeInteger(claim.expires_at));
  assert.equal(store.issue(), undefined);
  for (const invalid of [
    undefined, fakeClaim, secret + '=', { toString: () => secret },
  ]) assert.equal(store.consume(invalid, scope, persist), false);
  for (const recipient of [
    undefined, Object.create(scope), deployment, { ...scope, issuer: 'Hub-owner' },
    { ...scope, rpID: 'hub.example.test' }, { ...scope, origin: scope.origin + '/' },
    { ...scope, origin: { toString: () => scope.origin } },
  ]) assert.equal(store.consume(secret, recipient, persist), false);

  assert.equal(store.consume(secret, scope, persist), true);
  assert.equal(db.prepare('SELECT * FROM main.owner_bootstrap_claims').get(), undefined);
  assert.deepEqual({ ...db.prepare('SELECT * FROM main.owner_passkey_credentials').get() }, {
    issuer: scope.issuer, origin: scope.origin, rp_id: scope.rpID,
    credential_id: credential.id, version: credential.version, public_key: credential.publicKey,
    counter: credential.counter, active: 1,
  });
  db.exec('DELETE FROM main.owner_passkey_credentials');
  assert.equal(store.consume(secret, scope, persist), false);
});

test('invalid or decreasing clock readings cannot replace a claim', t => {
  const { db, ownerStoreLock } = fixture(t);
  let clock = () => 100;
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent, () => clock());
  const secret = store.issue();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  const claim = db.prepare('SELECT * FROM main.owner_bootstrap_claims');
  const before = claim.get();

  for (const invalid of [NaN, Infinity, -1, 100.5, Number.MAX_SAFE_INTEGER, 99]) {
    let reads = 0;
    clock = () => {
      reads += 1;
      return invalid;
    };
    assert.equal(store.issue(), undefined);
    assert.equal(reads, 1);
    assert.deepEqual(claim.get(), before);

    reads = 0;
    clock = () => ++reads === 1 ? before.expires_at : invalid;
    assert.equal(store.issue(), undefined);
    assert.equal(reads, 2);
    assert.equal(db.isTransaction, false);
    assert.deepEqual(claim.get(), before);
  }

  clock = () => before.expires_at;
  const next = store.issue();
  assert.match(next, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(next, secret);
  assert.equal(store.consume(next, scope, persist), true);
});

test('invalid or decreasing clock readings reject redemption and roll back both writes', t => {
  const { db, ownerStoreLock } = fixture(t);
  let now = 100;
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent, () => now);
  const secret = store.issue();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  const claim = db.prepare('SELECT * FROM main.owner_bootstrap_claims');
  const before = claim.get();
  const owners = db.prepare('SELECT count(*) AS n FROM main.owner_passkey_credentials');

  for (const invalid of [NaN, Infinity, -1, 100.5, Number.MAX_SAFE_INTEGER, 99]) {
    now = invalid;
    let called = false;
    assert.equal(store.consume(secret, scope, () => {
      called = true;
      return true;
    }), false);
    assert.equal(called, false);

    now = 100;
    let wrote;
    assert.equal(store.consume(secret, scope, insert => {
      wrote = persist(insert);
      now = invalid;
      return wrote;
    }), false);
    assert.equal(wrote, true);
    assert.equal(db.isTransaction, false);
    assert.deepEqual(claim.get(), before);
    assert.equal(owners.get().n, 0);
  }

  now = 100;
  assert.equal(store.consume(secret, scope, persist), true);
});

test('wall-clock rollback leaves the monotonic deadline unchanged', t => {
  const { db, ownerStoreLock } = fixture(t);
  let wallTime = 1_800_000_000_000;
  let now = 0;
  let authorized = true;
  t.mock.method(Date, 'now', () => wallTime);
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, () => authorized, () => now);
  const previous = store.issue();
  now += 10 * 60 * 1000 - 1;
  wallTime -= 60 * 60 * 1000;
  assert.equal(store.issue(), undefined);
  let wrote;
  assert.equal(store.consume(previous, scope, insert => {
    wrote = persist(insert);
    now += 1;
    return wrote;
  }), false);
  assert.equal(wrote, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_passkey_credentials').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_bootstrap_claims').get().n, 1);
  wallTime -= 60 * 60 * 1000;
  let called = false;
  assert.equal(store.consume(previous, scope, () => { called = true; return true; }), false);
  assert.equal(called, false);
  authorized = false;
  assert.equal(store.issue(), undefined);
  authorized = true;
  const next = store.issue();
  assert.match(next, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(next, previous);
  assert.equal(store.consume(previous, scope, persist), false);
  assert.equal(store.consume(next, scope, persist), true);
});

test('reopening the store after shutdown invalidates the pending claim and requires fresh consent', t => {
  const initial = fixture(t);
  const first = createOwnerBootstrapClaimStore(initial.ownerStoreLock, scope, consent, () => 0);
  const previous = first.issue();
  assert.match(previous, /^[A-Za-z0-9_-]{43}$/);
  initial.close();
  assert.equal(initial.sidecar.isOpen, false);
  assert.equal(initial.db.isOpen, false);

  const { db, ownerStoreLock } = initial.reopen();
  let authorized = false;
  let consentChecks = 0;
  const restarted = createOwnerBootstrapClaimStore(ownerStoreLock, scope, () => {
    consentChecks += 1;
    return authorized;
  }, () => 0);
  assert.equal(restarted.consume(previous, scope, persist), false);
  assert.equal(consentChecks, 0);
  assert.equal(restarted.issue(), undefined);
  assert.equal(consentChecks, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_bootstrap_claims').get().n, 1);
  authorized = true;
  const next = restarted.issue();
  assert.equal(consentChecks, 2);
  assert.match(next, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(next, previous);
  assert.equal(first.consume(previous, scope, persist), false);
  assert.equal(restarted.consume(previous, scope, persist), false);
  assert.equal(restarted.consume(next, scope, persist), true);
});

test('a claim remains redeemable when a second process cannot acquire the owner store lock', t => {
  const { db, ownerStoreLock, credentialPath, sidecarPath } = fixture(t);
  const first = createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent);
  const secret = first.issue();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);

  const lockModule = new URL('./owner-store-lock.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { DatabaseSync } from 'node:sqlite';

    const [lockModule, credentialPath, sidecarPath] = process.argv.slice(1);
    const { acquireOwnerStoreLock } = await import(lockModule);
    const db = new DatabaseSync(credentialPath, {});
    try {
      const sidecar = new DatabaseSync(sidecarPath, {});
      let lock;
      try {
        sidecar.exec('PRAGMA busy_timeout = 0');
        lock = acquireOwnerStoreLock(db, sidecar, sidecarPath);
        assert.equal(lock, null);
        assert.equal(sidecar.isTransaction, false);
      } finally {
        if (lock) lock.close();
        else sidecar.close();
      }
    } finally {
      db.close();
    }
  `, '--', lockModule, credentialPath, sidecarPath], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.status, 0, child.stderr);

  assert.equal(first.consume(secret, scope, persist), true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_passkey_credentials').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_bootstrap_claims').get().n, 0);
});

test('losing the sidecar during persistence rolls back both writes and disables the store', t => {
  const { db, sidecar, ownerStoreLock } = fixture(t);
  let consentChecks = 0;
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, () => {
    consentChecks += 1;
    return true;
  });
  const secret = store.issue();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  const before = db.prepare('SELECT * FROM main.owner_bootstrap_claims').get();

  let wrote;
  let saved;
  assert.equal(store.consume(secret, scope, insert => {
    saved = insert;
    wrote = persist(insert);
    sidecar.exec('ROLLBACK');
    return wrote;
  }), false);
  assert.equal(wrote, true);
  assert.equal(sidecar.isTransaction, false);
  assert.equal(db.isTransaction, false);
  assert.equal(saved(credential), false);
  assert.deepEqual(db.prepare('SELECT * FROM main.owner_bootstrap_claims').get(), before);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_passkey_credentials').get().n, 0);

  assert.equal(store.issue(), undefined);
  assert.equal(consentChecks, 1);
  let called = false;
  assert.equal(store.consume(secret, scope, insert => {
    called = true;
    return persist(insert);
  }), false);
  assert.equal(called, false);
});

test('a rollback failure leaves the active lock reserved for the disabled store', t => {
  const { db, ownerStoreLock } = fixture(t);
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent);
  const secret = store.issue();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  const claim = db.prepare('SELECT * FROM main.owner_bootstrap_claims');
  const before = claim.get();

  let wrote;
  assert.equal(store.consume(secret, scope, insert => {
    wrote = persist(insert);
    // End the transaction early so the store's own ROLLBACK fails.
    db.exec('ROLLBACK');
    return false;
  }), false);
  assert.equal(wrote, true);
  assert.equal(ownerStoreLock.requireDatabase(), db);
  assert.equal(store.consume(secret, scope, persist), false);
  assert.equal(store.issue(), undefined);
  assert.throws(() => createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent), TypeError);
  assert.deepEqual(claim.get(), before);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_passkey_credentials').get().n, 0);
});

test('an owner row in the exact scope blocks both operations even when inactive', t => {
  const { db, ownerStoreLock } = fixture(t);
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent);
  insertOwner(db, { ...scope, origin: 'https://other.example.test' });
  const secret = store.issue();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  insertOwner(db);
  let called = false;
  assert.equal(store.consume(secret, scope, () => { called = true; }), false);
  assert.equal(called, false);
  db.exec('DELETE FROM main.owner_bootstrap_claims');
  assert.equal(store.issue(), undefined);
});

test('rolls back the claim and credential on callback failure and revokes the writer', async t => {
  const { db, ownerStoreLock } = fixture(t);
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent);
  const secret = store.issue();
  let saved;
  for (const complete of [
    () => { throw new Error('fixture failure'); },
    () => false,
    async () => { throw new Error('asynchronous failure'); },
    insert => { insert(credential); return true; },
  ]) {
    let wrote;
    assert.equal(store.consume(secret, scope, insert => {
      saved = insert;
      wrote = persist(insert);
      return complete(insert);
    }), false);
    assert.equal(wrote, true);
    assert.equal(saved(credential), false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_passkey_credentials').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM main.owner_bootstrap_claims').get().n, 1);
  }

  let lateWrite;
  assert.equal(store.consume(secret, scope, async insert => {
    await Promise.resolve();
    lateWrite = insert(credential);
    return true;
  }), false);
  await Promise.resolve();
  assert.equal(lateWrite, false);
  assert.equal(store.consume(secret, scope, () => true), false);
  assert.equal(store.consume(secret, scope, insert => insert({ ...credential, counter: '7' })), false);
  assert.equal(store.consume(secret, scope, persist), true);
});

test('fails closed on missing, read-only, closed, or unconvertible storage', t => {
  const { db, ownerStoreLock } = fixture(t, { provision: false });
  const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent);
  assert.equal(store.issue(), undefined);
  assert.equal(store.consume(fakeClaim, scope, persist), false);
  assert.equal(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name = 'owner_bootstrap_claims'").get(), undefined);

  db.exec(ownerBootstrapClaimSchema);
  const secret = store.issue();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  db.exec('PRAGMA query_only = ON');
  assert.equal(store.consume(secret, scope, persist), false);
  db.exec('PRAGMA query_only = OFF');
  db.exec('UPDATE main.owner_bootstrap_claims SET expires_at = 9223372036854775807');
  assert.equal(store.consume(secret, scope, persist), false);
  db.exec('DROP TABLE main.owner_passkey_credentials');
  assert.equal(store.issue(), undefined);
  assert.equal(store.consume(secret, scope, persist), false);

  db.close();
  assert.equal(store.issue(), undefined);
  assert.equal(store.consume(secret, scope, persist), false);
});

test('holds the credential database write lock across persistence', t => {
  const { credentialPath, ownerStoreLock } = fixture(t);
  const other = new DatabaseSync(credentialPath, {});
  try {
    other.exec('PRAGMA busy_timeout = 0');
    const store = createOwnerBootstrapClaimStore(ownerStoreLock, scope, consent);
    const secret = store.issue();
    assert.match(secret, /^[A-Za-z0-9_-]{43}$/);

    let writeError;
    assert.equal(store.consume(secret, scope, insert => {
      try {
        other.exec('BEGIN IMMEDIATE');
        other.exec('ROLLBACK');
      } catch (error) {
        writeError = error;
      }
      return persist(insert);
    }), true);
    assert.equal(writeError?.errcode, 5);
    assert.equal(other.isTransaction, false);
    other.exec('BEGIN IMMEDIATE');
    other.exec('ROLLBACK');
  } finally {
    other.close();
  }
});

test('explicit trusted host port feeds only the existing one-use enrollment without fallback', t => {
  const {db,ownerStoreLock}=fixture(t);
  const received=new WeakSet();
  const approved=Object.freeze({});
  received.add(approved);
  let checks=0;
  assert.throws(()=>createOwnerBootstrapClaimStore(ownerStoreLock,scope,consent,()=>100,()=>true),TypeError);
  const bootstrap=createOwnerBootstrapClaimStore(ownerStoreLock,scope,undefined,()=>100,(opaque,expected)=>{
    assert.ok(Object.isFrozen(expected));
    assert.deepEqual(expected,scope);
    checks++;
    if(!received.has(opaque)) return false;
    received.delete(opaque);
    return true;
  });
  const count=()=>db.prepare('SELECT count(*) AS n FROM main.owner_bootstrap_claims').get().n;
  assert.equal(bootstrap.issue(),undefined);
  assert.equal(checks,0);
  assert.equal(bootstrap.issue(Object.freeze({})),undefined);
  assert.equal(checks,1);
  assert.equal(count(),0);
  const secret=bootstrap.issue(approved);
  assert.match(secret,/^[A-Za-z0-9_-]{43}$/u);
  assert.equal(count(),1);
  assert.equal(bootstrap.issue(approved),undefined);
  assert.equal(checks,2);
  assert.equal(bootstrap.consume(secret,scope,persist),true);
  assert.equal(bootstrap.consume(secret,scope,persist),false);
  assert.equal(bootstrap.issue(approved),undefined);
  assert.equal(count(),0);
});

test('first owner enrollment enables signed sessions and rechecks the independent pin after restart and revocation', async t => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { createOwnerCredentialReader } = await import('./owner-credential-reader.mjs');
  const { createOwnerCredentialCounter } = await import('./owner-credential-counter.mjs');
  const initial = fixture(t);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const publicKeyBytes = Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x, 'base64url'),
    Buffer.from('225820', 'hex'), Buffer.from(y, 'base64url'),
  ]);
  const enrolled = { id: 'b3duZXI', version: 'v1', publicKey: publicKeyBytes, counter: 0 };
  const context = {}, browser = {};
  const approved = Object.freeze({});
  const approvals = new Map([[approved, scope]]);
  // This represents a separately protected active-owner store, not the credential database.
  let pin = null;
  const readPinnedOwner = selected => {
    assert.ok(Object.isFrozen(selected));
    assert.deepEqual(selected, scope);
    return pin && { ...pin };
  };
  function mount({ db, ownerStoreLock }) {
    return createProtectedOwnerServices({
      readPinnedOwner,
      sessionConfiguration: {
        ...scope, wallClock: () => 1000, monotonicClock: () => 1000,
        verifyIngress: value => value === context ? { origin: scope.origin, browser } : undefined,
        readOwnerCredential: createOwnerCredentialReader(db),
        updateOwnerCounter: createOwnerCredentialCounter(db),
      },
      resolveOwnerRequest: req => req.fixtureContext === context && req.fixtureOrigin === scope.origin
        ? { context, origin: scope.origin, sessionId: req.sessionId } : undefined,
      bootstrap: {
        ownerStoreLock, deployment: scope, monotonicNow: () => 100,
        consumeVerifiedConsent(receipt, selected) {
          assert.ok(Object.isFrozen(selected));
          assert.deepEqual(selected, scope);
          const allowed = approvals.get(receipt);
          if (allowed !== selected && (!allowed || allowed.issuer !== selected.issuer ||
              allowed.origin !== selected.origin || allowed.rpID !== selected.rpID)) return false;
          approvals.delete(receipt);
          return true;
        },
      },
    });
  }
  function assertion(begun, counter) {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get',
      challenge: begun.options.challenge, origin: scope.origin }));
    const authenticatorData = Buffer.concat([createHash('sha256').update(scope.rpID).digest(), Buffer.alloc(5)]);
    authenticatorData[32] = 0x05;
    authenticatorData.writeUInt32BE(counter, 33);
    const signed = Buffer.concat([authenticatorData, createHash('sha256').update(clientData).digest()]);
    return { browserBinding: begun.browserBinding, response: {
      id: enrolled.id, rawId: enrolled.id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: sign('sha256', signed, privateKey).toString('base64url') },
    } };
  }
  const count = db => db.prepare('SELECT count(*) AS n FROM main.owner_passkey_credentials').get().n;
  const status = (service, sessionId) => {
    let result;
    service.ownerSelf({ method: 'GET', headers: {}, fixtureContext: context,
      fixtureOrigin: scope.origin, sessionId }, {
      writeHead(code) { result = code; return this; }, end() {},
    });
    return result;
  };
  const services = mount(initial);
  t.after(() => services.stopOwnerSessions());
  assert.equal(services.beginOwnerSession(context), undefined);
  assert.equal(services.issueBootstrap(), undefined);
  assert.equal(services.issueBootstrap(Object.freeze({})), undefined);
  assert.equal(count(initial.db), 0);
  const claim = services.issueBootstrap(approved);
  assert.match(claim, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(services.consumeBootstrap(claim, { ...scope, issuer: 'other' }, () => assert.fail()), false);
  assert.equal(services.consumeBootstrap(fakeClaim, scope, () => assert.fail()), false);
  assert.equal(count(initial.db), 0);
  // The callback is trusted fixture registration, not a cryptographic registration ceremony.
  assert.equal(services.consumeBootstrap(claim, scope, insert => insert(enrolled)), true);
  assert.equal(count(initial.db), 1);
  pin = { credentialId: enrolled.id, version: enrolled.version };
  const begun = services.beginOwnerSession(context);
  const session = await services.finishOwnerSession(context, assertion(begun, 1));
  assert.match(session, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(status(services, session), 200);
  assert.equal(initial.db.prepare('SELECT counter FROM main.owner_passkey_credentials').get().counter, 1);
  services.stopOwnerSessions();
  initial.close();

  const reopened = initial.reopen();
  const restarted = mount(reopened);
  t.after(() => restarted.stopOwnerSessions());
  assert.equal(status(restarted, session), 403);
  assert.equal(await restarted.finishOwnerSession(context, assertion(begun, 2)), undefined);
  const fresh = restarted.beginOwnerSession(context);
  const freshSession = await restarted.finishOwnerSession(context, assertion(fresh, 2));
  assert.match(freshSession, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(status(restarted, freshSession), 200);
  const stale = restarted.beginOwnerSession(context);
  pin = null;
  assert.equal(status(restarted, freshSession), 403);
  assert.equal(await restarted.finishOwnerSession(context, assertion(stale, 3)), undefined);
  assert.equal(restarted.beginOwnerSession(context), undefined);
  assert.equal(reopened.db.prepare('SELECT counter FROM main.owner_passkey_credentials').get().counter, 2);
  pin = { credentialId: enrolled.id, version: enrolled.version };
  assert.equal(status(restarted, freshSession), 403);
  assert.equal(await restarted.finishOwnerSession(context, assertion(stale, 3)), undefined);
  const recovered = restarted.beginOwnerSession(context);
  assert.notEqual(recovered.options.challenge, stale.options.challenge);
  const recoveredSession = await restarted.finishOwnerSession(context, assertion(recovered, 3));
  assert.match(recoveredSession, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(status(restarted, recoveredSession), 200);
  assert.equal(status(restarted, freshSession), 403);
  restarted.stopOwnerSessions();
  assert.equal(status(restarted, recoveredSession), 403);
  assert.equal(restarted.beginOwnerSession(context), undefined);
  assert.equal(await restarted.finishOwnerSession(context, assertion(recovered, 4)), undefined);
});
