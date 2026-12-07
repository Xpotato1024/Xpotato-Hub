import { deepStrictEqual, equal, rejects } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import {
  claimInFixture,
  fixtureRunners,
  fixtureWork,
  readFixture,
  revokeFixtureGrant,
  seedFixture,
  type FixtureWorkerInput,
} from './work-claim-sqlite.fixture.ts';
import type { ClaimableWork, WorkClaimCommand, WorkClaimRecord, WorkClaimResult } from './work-claim.ts';

let tempRoot: string;
before(() => {
  tempRoot = mkdtempSync(resolve(tmpdir(), 'hub-work-claim-sqlite-'));
});
after(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true });
});

function database(name: string): string {
  const path = join(tempRoot, `${name}.db`);
  seedFixture(path);
  return path;
}

function command(requestId: string, runnerId: string = fixtureRunners[0]): WorkClaimCommand {
  const { workId, scope, revision } = fixtureWork;
  return { runnerId, request: { requestId, workId, scope, expectedRevision: revision } };
}

function claimed({ request }: WorkClaimCommand): WorkClaimRecord['receipt'] {
  return { requestId: request.requestId, expectedRevision: 3, status: 'claimed', revision: 4 };
}

function assertDurable(path: string, work: ClaimableWork, records: WorkClaimRecord[]): void {
  deepStrictEqual(readFixture(path), {
    work: [work],
    journal: records.map((record) => ({ requestId: record.command.request.requestId, record })),
  });
}

function workerResult(worker: Worker): Promise<WorkClaimResult> {
  return new Promise((resolveResult, reject) => {
    let receipt: WorkClaimResult | undefined;
    worker.once('message', (message: WorkClaimResult) => { receipt = message; });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code === 0 && receipt !== undefined) resolveResult(receipt);
      else reject(new Error(`SQLite claim worker exited with code ${code} without completing`));
    });
  });
}

async function raceClaims(path: string, first: WorkClaimCommand, second: WorkClaimCommand) {
  const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const workers: Worker[] = [];
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  function start(command: WorkClaimCommand): Worker {
    const workerData = { path, command, barrier } satisfies FixtureWorkerInput;
    const worker = new Worker(new URL('./work-claim-sqlite.fixture.ts', import.meta.url), { workerData });
    workers.push(worker);
    return worker;
  }

  try {
    const firstWorker = start(first);
    const secondWorker = start(second);
    const results = Promise.all([workerResult(firstWorker), workerResult(secondWorker)]);
    const deadline = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('Timed out waiting for SQLite claim workers')), 10000);
    });
    return await Promise.race([results, deadline]);
  } finally {
    clearTimeout(watchdog);
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}

test('SQLite commits one winner for distinct requests at the same revision', async () => {
  const path = database('distinct');
  const first = command('request-a');
  const second = command('request-b', fixtureRunners[1]);
  const [firstReceipt, secondReceipt] = await raceClaims(path, first, second);
  const firstWon = firstReceipt.status === 'claimed';
  const winner = firstWon ? first : second;
  const loser = firstWon ? second : first;
  const winningReceipt = claimed(winner);
  const losingReceipt: WorkClaimRecord['receipt'] = {
    status: 'revision-conflict', requestId: loser.request.requestId, expectedRevision: 3, currentRevision: 4,
  };
  const expectedReceipts = firstWon ? [winningReceipt, losingReceipt] : [losingReceipt, winningReceipt];
  deepStrictEqual([firstReceipt, secondReceipt], expectedReceipts);
  assertDurable(path, { ...fixtureWork, revision: 4, claimedBy: winner.runnerId }, [
    { command: first, receipt: expectedReceipts[0]! },
    { command: second, receipt: expectedReceipts[1]! },
  ]);
});

test('SQLite returns the same receipt to concurrent retries and journals the request once', async () => {
  const path = database('duplicate');
  const original = command('request-a');
  const receipt = claimed(original);
  deepStrictEqual(await raceClaims(path, original, original), [receipt, receipt]);
  const changedScope = {
    ...original,
    request: { ...original.request, scope: { ...original.request.scope, repoId: 'repo-b' } },
  };
  deepStrictEqual(await claimInFixture(path, changedScope), {
    requestId: 'request-a', expectedRevision: 3, status: 'request-id-conflict',
  });
  assertDurable(path, { ...fixtureWork, revision: 4, claimedBy: original.runnerId }, [
    { command: original, receipt },
  ]);
});

test('SQLite rolls back a work write when an error interrupts the claim before journaling', async () => {
  const path = database('rollback');
  const original = command('request-a');
  await rejects(claimInFixture(path, original, { failAfterWorkWrite: true }), /Injected failure after work write/);
  assertDurable(path, fixtureWork, []);

  const receipt = claimed(original);
  deepStrictEqual(await claimInFixture(path, original), receipt);
  assertDurable(path, { ...fixtureWork, revision: 4, claimedBy: original.runnerId }, [
    { command: original, receipt },
  ]);
});

test('SQLite replays the committed receipt after a lost response and reopening', async () => {
  const path = database('lost-response');
  const original = command('request-a');
  const receipt = claimed(original);
  async function loseResponse(): Promise<never> {
    equal((await claimInFixture(path, original)).status, 'claimed');
    throw new Error('Injected response loss after commit');
  }
  await rejects(loseResponse(), /Injected response loss after commit/);
  const work = { ...fixtureWork, revision: 4, claimedBy: original.runnerId };
  const journal = [{ command: original, receipt }];
  assertDurable(path, work, journal);

  revokeFixtureGrant(path, original.runnerId);
  deepStrictEqual(await claimInFixture(path, original), receipt);
  assertDurable(path, work, journal);
});

test('SQLite journals denial when a grant was revoked before the claim', async () => {
  const path = database('revoked');
  const original = command('request-a');
  revokeFixtureGrant(path, original.runnerId);
  const receipt: WorkClaimRecord['receipt'] = {
    status: 'denied', requestId: 'request-a', expectedRevision: 3,
  };
  deepStrictEqual(await claimInFixture(path, original), receipt);
  assertDurable(path, fixtureWork, [{ command: original, receipt }]);
});
