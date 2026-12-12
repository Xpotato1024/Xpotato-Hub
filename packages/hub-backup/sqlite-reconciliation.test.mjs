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

test('canonical export preserves own schema fields and agrees with SQLite serialization', async (t) => {
  const db = fixture(t).open();
  db.exec(RECONCILIATION_SCHEMA);
  const alternate = {
    ...snapshot,
    claimIds: ['claim-2', ...snapshot.claimIds],
    approvals: snapshot.approvals.map(({ claimId, approvalId }) =>
      Object.defineProperty({ claimId }, 'approvalId', { value: approvalId })),
    journal: [
      { receiptId: 'receipt-2', recordedAt: '2026-01-02T00:00:00.000Z', outcome: 'failed' },
      ...snapshot.journal,
    ],
  };
  Object.defineProperty(alternate, 'workspaceId', { enumerable: false });
  const expected = {
    ...alternate,
    workspaceId: snapshot.workspaceId,
    approvals: snapshot.approvals,
  };
  const text = exportBackup(alternate);
  assert.equal(text, exportBackup(expected));
  const envelope = JSON.parse(text);
  assert.equal(envelope.format, 'hub-workspace-logical');
  assert.equal(envelope.version, 1);

  // Asynchronous store-port reference. The D1 work-claim proof has no backup entry point.
  let replacement;
  const asyncStore = {
    async readTarget() {
      return { empty: replacement === undefined, generation: Number(replacement !== undefined) };
    },
    async replaceIfEmpty({ expectedGeneration, replacement: next }) {
      if (expectedGeneration !== 0 || replacement !== undefined) return false;
      replacement = next;
      return true;
    },
  };
  const store = openReconciliationStore(db);
  const localPlan = await planImport(text, store);
  const asyncPlan = await planImport(text, asyncStore);
  await applyImport(localPlan);
  await applyImport(asyncPlan);

  const readRow = () => db.prepare(`
    SELECT generation, workspace_id, reconciliation
    FROM main.hub_backup_reconciliation_v1 WHERE singleton = 1
  `).get();
  const row = readRow();
  assert.equal(row.generation, 1);
  assert.equal(row.workspace_id, replacement.workspaceId);
  assert.deepEqual(JSON.parse(row.reconciliation), replacement.reconciliation);
  assert.deepEqual(JSON.parse(row.reconciliation).journal,
    expected.journal.map((receipt) => ({ ...receipt, kind: 'historical-receipt' })));

  for (const [targetStore, plan] of [[store, localPlan], [asyncStore, asyncPlan]]) {
    await assert.rejects(applyImport(plan), /consumed import plan/);
    await assert.rejects(planImport(text, targetStore), /target is not empty/);
    await assert.rejects(planImport(exportBackup({ ...expected, workspaceId: 'workspace-2' }),
      targetStore), /target is not empty/);
    assert.deepEqual(await targetStore.readTarget(), { empty: false, generation: 1 });
  }
  assert.deepEqual(readRow(), row);
});

test('restore keeps the exported revision when the source advances before offline cutover', async (t) => {
  const db = fixture(t).open();
  db.exec(RECONCILIATION_SCHEMA);
  const source = { ...snapshot, journal: [...snapshot.journal] };
  const text = exportBackup(source);
  const lateReceipt = {
    receiptId: 'receipt-late', recordedAt: '2026-01-03T00:00:00.000Z', outcome: 'failed',
  };
  source.journal.push(lateReceipt);

  const store = openReconciliationStore(db);
  await applyImport(await planImport(text, store));
  const row = db.prepare('SELECT reconciliation FROM main.hub_backup_reconciliation_v1').get();
  assert.deepEqual(JSON.parse(row.reconciliation).journal,
    snapshot.journal.map((receipt) => ({ ...receipt, kind: 'historical-receipt' })));
  assert.deepEqual(JSON.parse(exportBackup(source)).payload.journal, [...snapshot.journal, lateReceipt]);
  await assert.rejects(planImport(exportBackup(source), store), /target is not empty/);
  assert.equal(db.prepare('SELECT reconciliation FROM main.hub_backup_reconciliation_v1')
    .get().reconciliation, row.reconciliation);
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
