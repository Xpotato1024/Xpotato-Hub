import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { acquireOwnerStoreLock, OwnerStoreLockError } from './owner-store-lock.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'hub-owner-store-lock-'));
  const credentialPath = join(directory, 'credentials.sqlite');
  const sidecarPath = join(directory, 'owner-lock.sqlite');
  const connections = [];
  t.after(() => {
    for (const db of connections.reverse()) {
      if (db.isOpen) db.close();
    }
    for (const path of [credentialPath, sidecarPath]) {
      for (const suffix of ['', '-journal', '-wal', '-shm']) {
        rmSync(path + suffix, { force: true });
      }
    }
    rmdirSync(directory);
  });

  function open(path, options = {}) {
    const db = new DatabaseSync(path, options);
    connections.push(db);
    return db;
  }

  return { credentialPath, sidecarPath, open };
}

test('one owner holds the sidecar while the credential database remains writable', t => {
  const { credentialPath, sidecarPath, open } = fixture(t);
  const credentialDb = open(credentialPath);
  const firstSidecar = open(sidecarPath);
  const secondSidecar = open(sidecarPath);
  const first = acquireOwnerStoreLock(credentialDb, firstSidecar, sidecarPath);
  assert.ok(first);
  assert.equal(first.requireDatabase(), credentialDb);
  first.requireDatabase().exec('CREATE TABLE sample (value INTEGER)');
  first.requireDatabase().exec('INSERT INTO sample VALUES (42)');

  assert.equal(acquireOwnerStoreLock(credentialDb, firstSidecar, sidecarPath), null);
  assert.equal(acquireOwnerStoreLock(credentialDb, secondSidecar, sidecarPath), null);
  assert.equal(secondSidecar.isTransaction, false);
  assert.equal(first.requireDatabase().prepare('SELECT value FROM sample').get().value, 42);

  first.close();
  first.close();
  assert.throws(() => first.requireDatabase(), {
    name: 'OwnerStoreLockError',
    code: 'ERR_OWNER_STORE_LOCK',
    message: 'Owner store lock is unavailable',
  });
  assert.equal(credentialDb.isOpen, true);

  const second = acquireOwnerStoreLock(credentialDb, secondSidecar, sidecarPath);
  assert.ok(second);
  assert.equal(second.requireDatabase(), credentialDb);
  second.close();
});

test('rejects path mismatches, credential aliases by exact path, and in-memory handles', t => {
  const { credentialPath, sidecarPath, open } = fixture(t);
  const credentialDb = open(credentialPath);
  const sameFile = open(credentialPath);
  const sidecarDb = open(sidecarPath);
  const memory = open(':memory:');
  const cases = [
    [credentialDb, sidecarDb, sidecarPath + '.wrong'],
    [credentialDb, credentialDb, credentialPath],
    [credentialDb, sameFile, credentialPath],
    [credentialDb, memory, sidecarPath],
    [memory, sidecarDb, sidecarPath],
  ];

  for (const [credentials, sidecar, expectedPath] of cases) {
    assert.equal(acquireOwnerStoreLock(credentials, sidecar, expectedPath), null);
    assert.equal(sidecar.isOpen, true);
    assert.equal(sidecar.isTransaction, false);
  }
});

test('rejects a read-only sidecar and preserves a caller transaction', t => {
  const { credentialPath, sidecarPath, open } = fixture(t);
  const credentialDb = open(credentialPath);
  const sidecarDb = open(sidecarPath);
  const readOnlySidecar = open(sidecarPath, { readOnly: true });

  assert.equal(acquireOwnerStoreLock(credentialDb, readOnlySidecar, sidecarPath), null);
  assert.equal(readOnlySidecar.isTransaction, false);
  sidecarDb.exec('BEGIN');
  assert.equal(acquireOwnerStoreLock(credentialDb, sidecarDb, sidecarPath), null);
  assert.equal(sidecarDb.isTransaction, true);
  sidecarDb.exec('ROLLBACK');
});

test('an owner rejects operations after loss of the sidecar transaction', t => {
  const { credentialPath, sidecarPath, open } = fixture(t);
  const credentialDb = open(credentialPath);
  const sidecarDb = open(sidecarPath);
  const owner = acquireOwnerStoreLock(credentialDb, sidecarDb, sidecarPath);
  assert.ok(owner);

  // ロック喪失を注入する。通常の呼び出し元は取得後に接続を操作しない。
  sidecarDb.exec('ROLLBACK');
  assert.throws(() => owner.requireDatabase(), OwnerStoreLockError);
  owner.close();
  assert.equal(credentialDb.isOpen, true);
});

test('abrupt child exit releases the sidecar lock', async t => {
  const { credentialPath, sidecarPath, open } = fixture(t);
  const credentialDb = open(credentialPath);
  const contender = open(sidecarPath);
  const lockModule = new URL('./owner-store-lock.mjs', import.meta.url).href;
  const source = `
    import { DatabaseSync } from 'node:sqlite';
    const [moduleUrl, credentialPath, sidecarPath] = process.argv.slice(1);
    const { acquireOwnerStoreLock } = await import(moduleUrl);
    const credentials = new DatabaseSync(credentialPath);
    const sidecar = new DatabaseSync(sidecarPath);
    const owner = acquireOwnerStoreLock(credentials, sidecar, sidecarPath);
    if (!owner) process.exit(1);
    process.on('disconnect', () => process.exit(1));
    process.send(owner.requireDatabase() === credentials ? 'locked' : 'invalid');
  `;
  const child = spawn(process.execPath, [
    '--input-type=module', '--eval', source, '--', lockModule, credentialPath, sidecarPath,
  ], { env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const stopped = once(child, 'close');

  try {
    const [message] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(10_000) }),
      stopped.then(() => assert.fail('Child exited before acquiring the lock')),
    ]);
    assert.equal(message, 'locked');
    assert.equal(acquireOwnerStoreLock(credentialDb, contender, sidecarPath), null);
  } finally {
    child.kill('SIGKILL');
    await stopped;
  }

  const owner = acquireOwnerStoreLock(credentialDb, contender, sidecarPath);
  assert.ok(owner);
  owner.close();
});
