import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { isExpiredUnissuedSealingReady, openHub } from './storage.mjs';

test('readiness is bound to a durable openHub instance and its live schema', { skip: !process.env.HUB_TEST_TEMP_ROOT }, t => {
  const path = join(process.env.HUB_TEST_TEMP_ROOT, 'readiness.sqlite');
  const release = { runner: 'fixture-runner', fingerprint: Array(32).fill('AB').join(':'),
    repoId: 'fixture-repo', taskId: 'fixture-task', attemptId: `correction:${'a'.repeat(64)}`,
    repositoryId: '1', prId: '2', number: 3, headSha: 'b'.repeat(40), file: 'fixture.txt',
    expectedBytes: 1, expectedSha256: 'c'.repeat(64), releasedAt: 1000, expiresAt: 2000 };
  const workId = 'fixture-work';
  const resolveExpiredUnissuedApproval = id => id === workId ? { workId, release } : null;
  const open = options => openHub(path, () => 2000, options);
  const initial = open();
  initial.close();
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec('DROP TABLE expired_correction_releases');
  const legacy = open({ existing: true, resolveExpiredUnissuedApproval });
  assert.equal(isExpiredUnissuedSealingReady(legacy), false);
  assert.equal(legacy.readCorrectionOutcome(workId, release), null);
  legacy.close();
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'expired_correction_releases'").get().n, 0);
  const ready = open({ resolveExpiredUnissuedApproval });
  assert.equal(isExpiredUnissuedSealingReady(ready), true);
  assert.deepEqual(ready.readCorrectionOutcome(workId, release), { status: 'expired-unissued', workId, release });
  ready.close();
  assert.equal(isExpiredUnissuedSealingReady(ready), false);
  const existing = open({ existing: true, resolveExpiredUnissuedApproval });
  assert.equal(isExpiredUnissuedSealingReady(existing), true);
  const readOnly = open({ existing: true, readOnly: true, resolveExpiredUnissuedApproval });
  const noResolver = open({ existing: true });
  const asyncResolver = open({ existing: true, resolveExpiredUnissuedApproval: async () => null });
  assert.equal(isExpiredUnissuedSealingReady(readOnly), false);
  assert.equal(isExpiredUnissuedSealingReady(noResolver), false);
  assert.equal(isExpiredUnissuedSealingReady(asyncResolver), false);
  readOnly.close(); noResolver.close(); asyncResolver.close();
  db.exec('DROP TABLE expired_correction_releases; CREATE TABLE expired_correction_releases (work_id TEXT) STRICT');
  assert.equal(isExpiredUnissuedSealingReady(existing), false);
  existing.close();
  const malformed = open({ existing: true, resolveExpiredUnissuedApproval });
  assert.equal(isExpiredUnissuedSealingReady(malformed), false);
  malformed.close();
  assert.equal(isExpiredUnissuedSealingReady({ ready: true }), false);
});

test('unknown existing database is not migrated', { skip: !process.env.HUB_TEST_TEMP_ROOT }, () => {
  const path = join(process.env.HUB_TEST_TEMP_ROOT, 'unknown.sqlite');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE unrelated (value TEXT)');
  assert.throws(() => openHub(path, Date.now, { existing: true, resolveExpiredUnissuedApproval: () => null }));
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name), ['unrelated']);
  db.close();
});

test('memory databases and arbitrary objects cannot claim readiness', t => {
  const hub = openHub(':memory:', Date.now, { resolveExpiredUnissuedApproval: () => null });
  t.after(() => hub.close());
  assert.equal(isExpiredUnissuedSealingReady(hub), false);
  assert.equal(isExpiredUnissuedSealingReady({ ready: true }), false);
});
