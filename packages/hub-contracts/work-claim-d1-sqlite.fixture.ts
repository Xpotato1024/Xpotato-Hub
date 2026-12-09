import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { claimWithD1Proof, d1ProofSchema, type D1ProofBinding } from './work-claim-d1.proof.ts';
import type { WorkClaimCommand } from './work-claim.ts';

// SQLite receives a deterministic stand-in for its own clock. Claims bind no time value.
export const fixtureNowMs = 10_123;
export const scope = { workspaceId: 'workspace-a', projectId: 'project-a', repoId: 'repo-a' };
export const scopeKeys = [scope.workspaceId, scope.projectId, scope.repoId] as const;

class Prepared {
  readonly sql: string;
  readonly values: (string | number)[];

  constructor(sql: string, values: (string | number)[] = []) {
    this.sql = sql;
    this.values = values;
  }

  bind(...values: (string | number)[]): Prepared {
    return new Prepared(this.sql, values);
  }
}

export function openProofDb(path: string, nowMs = fixtureNowMs): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.function('strftime', (format, source) => {
      if (source !== 'now') throw new Error('Expected SQLite storage time');
      if (format === '%s') return String(Math.floor(nowMs / 1000));
      if (format === '%f') return new Date(nowMs).toISOString().slice(17, 23);
      throw new Error('Unexpected SQLite clock format');
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function sqliteBatchShim(db: DatabaseSync, fault?: 'interrupt' | 'lose-ack'): D1ProofBinding<Prepared> {
  return {
    prepare: (sql) => new Prepared(sql),
    async batch<Row>(statements: Prepared[]) {
      // Transaction control belongs to the test shim, never to the D1 proof.
      db.exec('BEGIN IMMEDIATE');
      let results: { success: boolean; results: Row[] }[];
      try {
        results = statements.map(({ sql, values }, index) => {
          // Fail the second SQL statement after SQLite executed the journal insert and its trigger.
          const statement = db.prepare(fault === 'interrupt' && index === 1
            ? 'SELECT * FROM injected_missing_table' : sql);
          // ?NNN parameters are named bindings in node:sqlite.
          const parameters = Object.fromEntries(values.map((value, i) => [`?${i + 1}`, value]));
          return { success: true, results: statement.all(parameters) as Row[] };
        });
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      if (fault === 'lose-ack') throw new Error('Injected response loss after commit');
      return results;
    },
  };
}

export function seedProofDb(db: DatabaseSync, revision = 3, claimedBy: string | null = null): void {
  for (const sql of d1ProofSchema) db.exec(sql);
  db.prepare('INSERT INTO work VALUES (?, ?, ?, ?, ?, ?)').run('work-a', ...scopeKeys, revision, claimedBy);
  const grant = db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)');
  for (const runner of ['runner-a', 'runner-b']) grant.run(runner, ...scopeKeys, fixtureNowMs + 1);
}

export function readProofDb(db: DatabaseSync) {
  const work = db.prepare('SELECT revision, claimed_by AS owner FROM work').get();
  const journal = db.prepare('SELECT request_id AS id, status FROM claim_journal ORDER BY request_id').all();
  return { work: { ...work }, journal: journal.map((row) => ({ ...row })) };
}

export type ProofWorkerInput = { path: string; command: WorkClaimCommand; barrier: SharedArrayBuffer };

if (!isMainThread) {
  const { path, command, barrier } = workerData as ProofWorkerInput;
  const db = openProofDb(path);
  try {
    const arrivals = new Int32Array(barrier);
    if (Atomics.add(arrivals, 0, 1) === 1) {
      Atomics.notify(arrivals, 0);
    } else if (Atomics.wait(arrivals, 0, 1, 5000) === 'timed-out') {
      throw new Error('D1 proof worker did not reach the start barrier');
    }
    const receipt = await claimWithD1Proof(sqliteBatchShim(db), { runnerId: command.runnerId }, command.request);
    parentPort!.postMessage(receipt);
  } finally {
    db.close();
  }
}
