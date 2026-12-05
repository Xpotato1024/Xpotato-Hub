import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { claimWithD1Proof } from './work-claim-d1.proof.ts';
import {
  fixtureNowMs, openProofDb, readProofDb, scope, scopeKeys, seedProofDb, sqliteBatchShim,
  type ProofWorkerInput,
} from './work-claim-d1-sqlite.fixture.ts';
import { decideWorkClaim, type WorkClaimResult, type WorkClaimState } from './work-claim.ts';

const runner = { runnerId: 'runner-a' };
const request = { requestId: 'request-a', workId: 'work-a', scope, expectedRevision: 3 };
const initialWork = { workId: request.workId, scope, revision: 3, claimedBy: null };
const initialGrant = { ...runner, scope, expiresAtMs: fixtureNowMs + 1 };

async function withDatabasePath(run: (path: string) => Promise<void>): Promise<void> {
  const root = process.env.HUB_D1_PROOF_TEMP_ROOT || tmpdir();
  assert.ok(isAbsolute(root), 'HUB_D1_PROOF_TEMP_ROOT must be an absolute path when set');
  const dir = mkdtempSync(join(realpathSync(root), 'hub-d1-'));
  const path = join(dir, 'proof.sqlite');
  try {
    await run(path);
  } finally {
    rmSync(path, { force: true });
    rmdirSync(dir);
  }
}

test('D1 SQL agrees with the shared rule for fresh requests in the proof schema', async (t) => {
  const cases = [
    { name: 'claim with one millisecond of grant remaining' },
    { name: 'expiry at the storage clock boundary', expiresAtMs: fixtureNowMs },
    { name: 'expiry before the storage clock boundary', expiresAtMs: fixtureNowMs - 1 },
    { name: 'wrong workspace', scope: { ...scope, workspaceId: 'workspace-b' } },
    { name: 'wrong project', scope: { ...scope, projectId: 'project-b' } },
    { name: 'wrong repo', scope: { ...scope, repoId: 'repo-b' } },
    { name: 'missing work in a granted scope', workId: 'work-b' },
    { name: 'revision conflict precedes already claimed', revision: 4, claimedBy: 'runner-b' },
    { name: 'already claimed at matching revision', claimedBy: 'runner-b' },
    { name: 'revision exhausted', revision: Number.MAX_SAFE_INTEGER, expectedRevision: Number.MAX_SAFE_INTEGER },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const payload = {
        ...request,
        scope: scenario.scope ?? scope,
        workId: scenario.workId ?? request.workId,
        expectedRevision: scenario.expectedRevision ?? request.expectedRevision,
      };
      const work = { ...initialWork, revision: scenario.revision ?? 3, claimedBy: scenario.claimedBy ?? null };
      const expiresAtMs = scenario.expiresAtMs ?? initialGrant.expiresAtMs;
      const state: WorkClaimState = {
        nowMs: fixtureNowMs,
        prior: null,
        grant: scenario.scope ? null : { ...initialGrant, expiresAtMs },
        work: scenario.scope || scenario.workId ? null : work,
      };
      const decision = decideWorkClaim({ ...runner, request: payload }, state);
      assert.notEqual(decision.kind, 'return');
      const db = openProofDb(':memory:');
      try {
        seedProofDb(db, work.revision, work.claimedBy);
        db.prepare('UPDATE grants SET expires_at_ms = ? WHERE runner_id = ?').run(expiresAtMs, runner.runnerId);
        const receipt = await claimWithD1Proof(sqliteBatchShim(db), runner, payload);
        assert.deepEqual(receipt, decision.kind === 'return' ? decision.receipt : decision.record.receipt);
        const after = decision.kind === 'claim' ? decision.work : work;
        assert.deepEqual(readProofDb(db), {
          work: { revision: after.revision, owner: after.claimedBy },
          journal: [{ id: request.requestId, status: receipt.status }],
        });
      } finally {
        db.close();
      }
    });
  }
});

test('an interrupted batch rolls back both writes and response loss permits durable replay', async () => {
  await withDatabasePath(async (path) => {
    let db = openProofDb(path);
    try {
      seedProofDb(db);
      await assert.rejects(claimWithD1Proof(sqliteBatchShim(db, 'interrupt'), runner, request), /injected_missing_table/);
    } finally {
      db.close();
    }
    db = openProofDb(path);
    try {
      assert.deepEqual(readProofDb(db), { work: { revision: 3, owner: null }, journal: [] });
      await assert.rejects(claimWithD1Proof(sqliteBatchShim(db, 'lose-ack'), runner, request), /response loss after commit/);
    } finally {
      db.close();
    }
    db = openProofDb(path, fixtureNowMs + 1);
    try {
      const binding = sqliteBatchShim(db);
      const fields = { requestId: request.requestId, expectedRevision: 3 };
      assert.deepEqual(await claimWithD1Proof(binding, runner, request), { ...fields, status: 'claimed', revision: 4 });
      for (const changed of [
        { ...request, workId: 'work-b' },
        { ...request, expectedRevision: 4 },
        { ...request, scope: { ...scope, workspaceId: 'workspace-b' } },
        { ...request, scope: { ...scope, projectId: 'project-b' } },
        { ...request, scope: { ...scope, repoId: 'repo-b' } },
      ]) {
        assert.deepEqual(await claimWithD1Proof(binding, runner, changed), {
          ...fields, expectedRevision: changed.expectedRevision, status: 'request-id-conflict',
        });
      }
      assert.deepEqual(await claimWithD1Proof(binding, { runnerId: 'runner-b' }, request), { ...fields, status: 'denied' });
      assert.deepEqual(readProofDb(db), {
        work: { revision: 4, owner: runner.runnerId }, journal: [{ id: request.requestId, status: 'claimed' }],
      });
    } finally {
      db.close();
    }
  });
});

test('competing batches on separate SQLite connections produce one durable winner', async () => {
  await withDatabasePath(async (path) => {
    const db = openProofDb(path);
    try {
      seedProofDb(db);
    } finally {
      db.close();
    }

    const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const inputs: ProofWorkerInput[] = [
      { path, barrier, command: { ...runner, request } },
      { path, barrier, command: { runnerId: 'runner-b', request: { ...request, requestId: 'request-b' } } },
    ];
    const workers: Worker[] = [];
    try {
      const receipts = await Promise.all(inputs.map((workerData) => {
        const worker = new Worker(new URL('./work-claim-d1-sqlite.fixture.ts', import.meta.url), { workerData });
        workers.push(worker);
        return new Promise<WorkClaimResult>((resolve, reject) => {
          worker.once('message', resolve);
          worker.once('error', reject);
          worker.once('exit', (code) => reject(new Error(`D1 proof worker exited before receipt (${code})`)));
        });
      }));
      const winner = receipts.findIndex((receipt) => receipt.status === 'claimed');
      assert.ok(winner >= 0);
      assert.deepEqual(receipts[winner], {
        requestId: inputs[winner].command.request.requestId, expectedRevision: 3, status: 'claimed', revision: 4,
      });
      assert.deepEqual(receipts[1 - winner], {
        requestId: inputs[1 - winner].command.request.requestId, expectedRevision: 3,
        status: 'revision-conflict', currentRevision: 4,
      });
      const reopened = openProofDb(path);
      try {
        const binding = sqliteBatchShim(reopened);
        reopened.prepare('DELETE FROM grants WHERE runner_id = ? AND workspace_id = ? AND project_id = ? AND repo_id = ?')
          .run(inputs[1 - winner].command.runnerId, ...scopeKeys);
        const loser = inputs[1 - winner].command;
        assert.deepEqual(await claimWithD1Proof(binding, loser, loser.request), receipts[1 - winner]);
        assert.deepEqual(readProofDb(reopened), {
          work: { revision: 4, owner: inputs[winner].command.runnerId },
          journal: inputs.map(({ command }, i) => ({ id: command.request.requestId, status: receipts[i].status })),
        });
      } finally {
        reopened.close();
      }
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  });
});
