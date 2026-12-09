import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyImport, exportBackup, planImport } from './index.mjs';
import { openReconciliationStore, RECONCILIATION_SCHEMA } from './sqlite-reconciliation.mjs';

const snapshot = {
  workspaceId: 'workspace-1',
  claimIds: ['claim-1'],
  approvals: [{ approvalId: 'approval-1', claimId: 'claim-1' }],
  journal: [{
    receiptId: 'receipt-1', recordedAt: '2026-01-01T00:00:00.000Z', outcome: 'succeeded',
  }],
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hub-backup-rehearsal-'));
  const path = join(directory, 'target.sqlite');
  const databases = new Set();
  t.after(() => {
    for (const db of databases) db.close();
    rmSync(directory, { recursive: true });
  });
  writeFileSync(path, '', { flag: 'wx' });
  return {
    directory,
    path,
    open(options = {}) {
      const db = new DatabaseSync(path, options);
      databases.add(db);
      return db;
    },
    close(db) {
      db.close();
      databases.delete(db);
    },
  };
}

test('restores an on-disk backup and verifies reconciliation after reopening SQLite', async (t) => {
  const target = fixture(t);
  const writer = target.open();
  writer.exec(RECONCILIATION_SCHEMA);
  const backupPath = join(target.directory, 'backup.json');
  writeFileSync(backupPath, exportBackup(snapshot), { flag: 'wx' });
  const store = openReconciliationStore(writer);
  await applyImport(await planImport(readFileSync(backupPath, 'utf8'), store));
  target.close(writer);

  const reader = target.open({ readOnly: true });
  const row = reader.prepare(`
    SELECT generation, workspace_id, reconciliation
    FROM main.hub_backup_reconciliation_v1
  `).get();
  assert.equal(row.generation, 1);
  assert.equal(row.workspace_id, snapshot.workspaceId);
  assert.deepEqual(JSON.parse(row.reconciliation), {
    claimIds: snapshot.claimIds,
    approvals: snapshot.approvals,
    journal: [{ ...snapshot.journal[0], kind: 'historical-receipt' }],
  });
  assert.deepEqual(
    reader.prepare('SELECT name FROM main.sqlite_schema').all().map(({ name }) => name),
    ['hub_backup_reconciliation_v1'],
  );
  await assert.rejects(
    planImport(readFileSync(backupPath, 'utf8'), openReconciliationStore(reader)),
    /target is not empty/,
  );
});

test('a competing SQLite connection consumes the target and invalidates the stale plan', async (t) => {
  const target = fixture(t);
  const first = target.open();
  first.exec(RECONCILIATION_SCHEMA);
  const second = target.open();
  const stale = await planImport(exportBackup(snapshot), openReconciliationStore(first));
  const winner = exportBackup({ ...snapshot, workspaceId: 'workspace-2' });
  await applyImport(await planImport(winner, openReconciliationStore(second)));
  await assert.rejects(applyImport(stale), /target changed/);
  const row = first.prepare('SELECT generation, workspace_id FROM main.hub_backup_reconciliation_v1').get();
  assert.equal(row.generation, 1);
  assert.equal(row.workspace_id, 'workspace-2');
});

test('rejects an unrelated database with the same table name without changing its bytes', (t) => {
  const target = fixture(t);
  const db = target.open();
  db.exec(`CREATE TABLE hub_backup_reconciliation_v1 (value TEXT);
    INSERT INTO hub_backup_reconciliation_v1 VALUES ('existing-data');`);
  const before = readFileSync(target.path);
  assert.throws(() => openReconciliationStore(db), /Invalid reconciliation database schema/);
  target.close(db);
  assert.deepEqual(readFileSync(target.path), before);
  const reader = target.open({ readOnly: true });
  assert.equal(reader.prepare('SELECT value FROM main.hub_backup_reconciliation_v1').get().value, 'existing-data');
});

test('rejects a temporary trigger installed after planning', async (t) => {
  const target = fixture(t);
  const db = target.open();
  db.exec(RECONCILIATION_SCHEMA);
  const plan = await planImport(exportBackup(snapshot), openReconciliationStore(db));
  db.exec(`
    CREATE TEMP TRIGGER interfere
    AFTER UPDATE ON main.hub_backup_reconciliation_v1
    BEGIN SELECT RAISE(ABORT, 'trigger fired'); END
  `);
  await assert.rejects(applyImport(plan), /Invalid reconciliation database schema/);
  assert.equal(db.prepare('SELECT generation FROM main.hub_backup_reconciliation_v1').get().generation, 0);
});
