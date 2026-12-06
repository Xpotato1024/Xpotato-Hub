import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  claimWork,
  decideWorkClaim,
  type ClaimableWork,
  type WorkClaimCommand,
  type WorkClaimRecord,
  type WorkScope,
} from './work-claim.ts';

// Synthetic inputs and a fixed storage clock for this experiment.
export const fixtureWork: ClaimableWork = {
  workId: 'work-a',
  scope: { workspaceId: 'workspace-a', projectId: 'project-a', repoId: 'repo-a' },
  revision: 3,
  claimedBy: null,
};
export const fixtureRunners = ['runner-a', 'runner-b'] as const;
const fixtureNowMs = 100;

function scopeKeys({ workspaceId, projectId, repoId }: WorkScope) {
  return [workspaceId, projectId, repoId] as const;
}

function withDb<T>(path: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    return run(db);
  } finally {
    db.close();
  }
}

export function seedFixture(path: string): void {
  withDb(path, (db) => {
    db.exec(`
      CREATE TABLE grants (
        runner_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL, repo_id TEXT NOT NULL, expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (runner_id, workspace_id, project_id, repo_id)
      );
      CREATE TABLE work (
        work_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL, repo_id TEXT NOT NULL,
        revision INTEGER NOT NULL, claimed_by TEXT,
        PRIMARY KEY (work_id, workspace_id, project_id, repo_id)
      );
      CREATE TABLE journal (
        request_id TEXT NOT NULL PRIMARY KEY, record_json TEXT NOT NULL
      );
    `);
    const { workId, scope, revision, claimedBy } = fixtureWork;
    db.prepare('INSERT INTO work VALUES (?, ?, ?, ?, ?, ?)')
      .run(workId, ...scopeKeys(scope), revision, claimedBy);
    const insertGrant = db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)');
    for (const runnerId of fixtureRunners) {
      insertGrant.run(runnerId, ...scopeKeys(scope), fixtureNowMs + 1);
    }
  });
}

export function revokeFixtureGrant(path: string, runnerId: string): void {
  withDb(path, (db) => {
    const result = db.prepare(`
      DELETE FROM grants WHERE runner_id = ? AND workspace_id = ? AND project_id = ? AND repo_id = ?
    `).run(runnerId, ...scopeKeys(fixtureWork.scope));
    if (result.changes !== 1) throw new Error('Expected one fixture grant to be revoked');
  });
}

export function readFixture(path: string) {
  return withDb(path, (db) => ({
    work: db.prepare(`
      SELECT work_id, workspace_id, project_id, repo_id, revision, claimed_by FROM work
    `).all().map((row): ClaimableWork => ({
      workId: row.work_id as string,
      scope: {
        workspaceId: row.workspace_id as string,
        projectId: row.project_id as string,
        repoId: row.repo_id as string,
      },
      revision: row.revision as number,
      claimedBy: row.claimed_by as string | null,
    })),
    journal: db.prepare('SELECT request_id, record_json FROM journal ORDER BY request_id')
      .all().map((row) => ({
        requestId: row.request_id as string,
        record: JSON.parse(row.record_json as string) as WorkClaimRecord,
      })),
  }));
}

type ClaimOptions = Readonly<{ beforeBegin?: () => void; failAfterWorkWrite?: boolean }>;

export function claimInFixture(path: string, command: WorkClaimCommand, options: ClaimOptions = {}) {
  return claimWork({
    async claimAtomically(command) {
      return withDb(path, (db) => transact(db, command, options));
    },
  }, { runnerId: command.runnerId }, command.request);
}

function transact(db: DatabaseSync, command: WorkClaimCommand, options: ClaimOptions) {
  const { runnerId, request: { requestId, workId, scope, expectedRevision } } = command;
  const keys = scopeKeys(scope);
  options.beforeBegin?.();
  db.exec('BEGIN IMMEDIATE');
  try {
    const journalRow = db.prepare('SELECT record_json FROM journal WHERE request_id = ?').get(requestId);
    const grantRow = db.prepare(`
      SELECT expires_at_ms FROM grants
      WHERE runner_id = ? AND workspace_id = ? AND project_id = ? AND repo_id = ?
    `).get(runnerId, ...keys);
    const workRow = db.prepare(`
      SELECT revision, claimed_by FROM work
      WHERE work_id = ? AND workspace_id = ? AND project_id = ? AND repo_id = ?
    `).get(workId, ...keys);
    const decision = decideWorkClaim(command, {
      nowMs: fixtureNowMs,
      prior: journalRow ? JSON.parse(journalRow.record_json as string) as WorkClaimRecord : null,
      grant: grantRow ? { runnerId, scope, expiresAtMs: grantRow.expires_at_ms as number } : null,
      work: workRow ? {
        workId, scope, revision: workRow.revision as number, claimedBy: workRow.claimed_by as string | null,
      } : null,
    });

    if (decision.kind === 'claim') {
      const result = db.prepare(`
        UPDATE work SET revision = ?, claimed_by = ?
        WHERE work_id = ? AND workspace_id = ? AND project_id = ? AND repo_id = ?
          AND revision = ? AND claimed_by IS NULL
      `).run(decision.work.revision, decision.work.claimedBy, workId, ...keys, expectedRevision);
      // BEGIN IMMEDIATE reserves the writer lock before the read. A miss here is a fixture error.
      if (result.changes !== 1) throw new Error('Locked fixture work row did not match the update');
      if (options.failAfterWorkWrite) throw new Error('Injected failure after work write');
    }
    if (decision.kind !== 'return') {
      db.prepare('INSERT INTO journal (request_id, record_json) VALUES (?, ?)')
        .run(requestId, JSON.stringify(decision.record));
    }
    db.exec('COMMIT');
    return decision.kind === 'return' ? decision.receipt : decision.record.receipt;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export type FixtureWorkerInput = Readonly<{
  path: string;
  command: WorkClaimCommand;
  barrier: SharedArrayBuffer;
}>;

function awaitPeer(barrier: SharedArrayBuffer): void {
  const arrivals = new Int32Array(barrier);
  if (Atomics.add(arrivals, 0, 1) === 1) {
    Atomics.notify(arrivals, 0);
  } else if (Atomics.wait(arrivals, 0, 1, 5000) === 'timed-out') {
    throw new Error('SQLite claim worker did not reach the start barrier');
  }
}

if (!isMainThread) {
  const { path, command, barrier } = workerData as FixtureWorkerInput;
  const receipt = await claimInFixture(path, command, { beforeBegin: () => awaitPeer(barrier) });
  parentPort!.postMessage(receipt);
}
