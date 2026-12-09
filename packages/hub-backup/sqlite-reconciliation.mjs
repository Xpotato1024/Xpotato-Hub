const TABLE = 'hub_backup_reconciliation_v1';
const DEFINITION = `CREATE TABLE ${TABLE} (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  generation INTEGER NOT NULL CHECK (generation IN (0, 1)),
  workspace_id TEXT,
  reconciliation TEXT,
  CHECK ((generation = 0 AND workspace_id IS NULL AND reconciliation IS NULL)
      OR (generation = 1 AND workspace_id IS NOT NULL AND reconciliation IS NOT NULL))
) STRICT`;

// Provision only a newly created, disposable rehearsal database.
export const RECONCILIATION_SCHEMA = `${DEFINITION};
  INSERT INTO ${TABLE} (singleton, generation) VALUES (1, 0);`;

function requireSchema(db) {
  const entries = db.prepare(`
    SELECT type, name, sql FROM main.sqlite_schema
    UNION ALL SELECT 'temp', name, sql FROM temp.sqlite_schema
  `).all();
  if (entries.length !== 1 || entries[0].type !== 'table' ||
      entries[0].name !== TABLE || entries[0].sql !== DEFINITION) {
    throw new Error('Invalid reconciliation database schema');
  }
}

/** Bind an already provisioned, caller-owned DatabaseSync to the backup store port. */
export function openReconciliationStore(db) {
  requireSchema(db);
  return {
    readTarget() {
      requireSchema(db);
      const target = db.prepare(`
        SELECT generation, workspace_id IS NULL AS empty
        FROM main.${TABLE} WHERE singleton = 1
      `).get();
      if (!target) throw new Error('Missing reconciliation target');
      return { empty: target.empty === 1, generation: target.generation };
    },
    replaceIfEmpty({ expectedGeneration, replacement }) {
      db.exec('BEGIN IMMEDIATE');
      try {
        requireSchema(db);
        const { workspaceId, reconciliation } = replacement;
        const records = {
          claimIds: reconciliation.claimIds,
          approvals: reconciliation.approvals.map(({ approvalId, claimId }) => ({
            approvalId, claimId,
          })),
          journal: reconciliation.journal.map(({ receiptId, recordedAt, outcome }) => ({
            receiptId, recordedAt, outcome, kind: 'historical-receipt',
          })),
        };
        const result = db.prepare(`
          UPDATE main.${TABLE}
          SET generation = generation + 1, workspace_id = ?, reconciliation = ?
          WHERE singleton = 1 AND generation = ?
            AND workspace_id IS NULL AND reconciliation IS NULL
        `).run(workspaceId, JSON.stringify(records), expectedGeneration);
        db.exec('COMMIT');
        return result.changes === 1;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
