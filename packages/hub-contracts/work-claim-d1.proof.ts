import { claimWork, type AuthenticatedRunner, type WorkClaimReceipt, type WorkClaimRequest } from './work-claim.ts';

export interface D1ProofStatement<Statement> {
  bind(...values: (string | number)[]): Statement;
}

export interface D1ProofBinding<Statement extends D1ProofStatement<Statement>> {
  prepare(sql: string): Statement;
  batch<Row>(statements: Statement[]): Promise<{ success: boolean; results?: Row[] }[]>;
}

// Isolated, synthetic schema for the proof. Do not use as a production migration.
export const d1ProofSchema = [
  `CREATE TABLE grants (
    runner_id TEXT NOT NULL, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
    repo_id TEXT NOT NULL, expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (runner_id, workspace_id, project_id, repo_id)
  ) STRICT`,
  `CREATE TABLE work (
    work_id TEXT NOT NULL, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
    repo_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
    claimed_by TEXT, PRIMARY KEY (work_id, workspace_id, project_id, repo_id)
  ) STRICT`,
  `CREATE TABLE claim_journal (
    request_id TEXT NOT NULL PRIMARY KEY, runner_id TEXT NOT NULL, work_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, repo_id TEXT NOT NULL,
    expected_revision INTEGER NOT NULL, status TEXT NOT NULL, receipt_revision INTEGER
  ) STRICT`,
  `CREATE TRIGGER apply_recorded_claim AFTER INSERT ON claim_journal
    WHEN NEW.status = 'claimed'
    BEGIN
      UPDATE work SET claimed_by = NEW.runner_id, revision = NEW.receipt_revision
      WHERE work_id = NEW.work_id AND workspace_id = NEW.workspace_id
        AND project_id = NEW.project_id AND repo_id = NEW.repo_id
        AND revision = NEW.expected_revision AND claimed_by IS NULL;
      SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'claim update did not match') END;
    END`,
] as const;

const recordDecision = `
  INSERT INTO claim_journal (
    request_id, runner_id, work_id, workspace_id, project_id, repo_id,
    expected_revision, status, receipt_revision
  )
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, decision.status,
    CASE decision.status
      WHEN 'claimed' THEN decision.revision + 1
      WHEN 'revision-conflict' THEN decision.revision
    END
  FROM (
    SELECT w.revision, CASE
      WHEN g.runner_id IS NULL THEN 'denied'
      WHEN w.work_id IS NULL THEN 'not-found'
      WHEN w.revision <> ?7 THEN 'revision-conflict'
      WHEN w.claimed_by IS NOT NULL THEN 'already-claimed'
      WHEN w.revision = 9007199254740991 THEN 'revision-exhausted'
      ELSE 'claimed'
    END AS status
    FROM (SELECT 1)
    LEFT JOIN grants g ON g.runner_id = ?2 AND g.workspace_id = ?4
      AND g.project_id = ?5 AND g.repo_id = ?6
      AND g.expires_at_ms > (
        CAST(strftime('%s', 'now') AS INTEGER) * 1000
        + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)
      )
    LEFT JOIN work w ON w.work_id = ?3 AND w.workspace_id = ?4
      AND w.project_id = ?5 AND w.repo_id = ?6
    WHERE NOT EXISTS (SELECT 1 FROM claim_journal WHERE request_id = ?1)
  ) AS decision`;

const readReceipt = `
  SELECT CASE
    WHEN runner_id <> ?2 THEN 'denied'
    WHEN work_id <> ?3 OR workspace_id <> ?4 OR project_id <> ?5 OR repo_id <> ?6
      OR expected_revision <> ?7 THEN 'request-id-conflict'
    ELSE status
  END AS status, receipt_revision AS revision
  FROM claim_journal WHERE request_id = ?1`;

type ReceiptRow = { status: string; revision: number | null };

function toReceipt(request: WorkClaimRequest, row: ReceiptRow): WorkClaimReceipt {
  const { requestId, expectedRevision } = request;
  const { status, revision } = row;
  const fields = { requestId, expectedRevision, status };
  switch (status) {
    case 'claimed':
    case 'revision-conflict':
      if (revision === null || !Number.isSafeInteger(revision) || revision < 0) {
        throw new Error('Invalid D1 proof receipt revision');
      }
      return status === 'claimed'
        ? { ...fields, status, revision }
        : { ...fields, status, currentRevision: revision };
    case 'denied':
    case 'not-found':
    case 'already-claimed':
    case 'revision-exhausted':
    case 'request-id-conflict':
      return { ...fields, status };
    default:
      throw new Error('Invalid D1 proof receipt status');
  }
}

/** Local proof entry point for a binding initialized with d1ProofSchema. */
export function claimWithD1Proof<Statement extends D1ProofStatement<Statement>>(
  db: D1ProofBinding<Statement>, runner: AuthenticatedRunner, request: WorkClaimRequest,
) {
  return claimWork({
    async claimAtomically({ runnerId, request }) {
      const { requestId, workId, scope, expectedRevision } = request;
      const values = [requestId, runnerId, workId, scope.workspaceId, scope.projectId, scope.repoId, expectedRevision];
      const results = await db.batch<ReceiptRow>([
        db.prepare(recordDecision).bind(...values),
        db.prepare(readReceipt).bind(...values),
      ]);
      const rows = results[1]?.results;
      if (results.length !== 2 || results[0]?.success !== true || results[1]?.success !== true || rows?.length !== 1) {
        throw new Error('D1 proof batch did not return one committed receipt');
      }
      return toReceipt(request, rows[0]);
    },
  }, runner, request);
}
