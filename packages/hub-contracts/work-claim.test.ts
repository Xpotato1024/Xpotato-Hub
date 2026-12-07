import { deepStrictEqual, equal, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import {
  claimWork,
  decideWorkClaim,
  type ClaimableWork,
  type WorkClaimCommand,
  type WorkClaimRecord,
  type WorkClaimRequest,
  type WorkClaimState,
  type WorkClaimStore,
} from './work-claim.ts';

const scope = { workspaceId: 'workspace-a', projectId: 'project-a', repoId: 'repo-a' };
const runner = { runnerId: 'runner-a' };
const otherRunner = { runnerId: 'runner-b' };

function request(requestId = 'request-a', expectedRevision = 3): WorkClaimRequest {
  return { requestId, expectedRevision, workId: 'work-a', scope };
}

class FixtureStore implements WorkClaimStore {
  nowMs = 100;
  grant: WorkClaimState['grant'] = { ...runner, scope, expiresAtMs: 101 };
  work: ClaimableWork = { workId: 'work-a', scope, revision: 3, claimedBy: null };
  journal = new Map<string, WorkClaimRecord>();
  calls = 0;
  workWrites = 0;

  async claimAtomically(command: WorkClaimCommand) {
    this.calls += 1;
    await Promise.resolve();
    // The fixture does not yield between reading its state and applying the decision.
    const { requestId } = command.request;
    const decision = decideWorkClaim(command, {
      nowMs: this.nowMs,
      grant: this.grant,
      work: this.work,
      prior: this.journal.get(requestId) ?? null,
    });
    if (decision.kind === 'return') return decision.receipt;
    this.journal.set(requestId, decision.record);
    if (decision.kind === 'claim') {
      this.work = decision.work;
      this.workWrites += 1;
    }
    return decision.record.receipt;
  }
}

test('validates before calling the store', async () => {
  const store = new FixtureStore();
  for (const expectedRevision of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    deepStrictEqual(await claimWork(store, runner, request('request-a', expectedRevision)), { status: 'invalid-request' });
  }
  equal((await claimWork(store, runner, { ...request(), requestId: 'request-a\n' })).status, 'invalid-request');
  equal((await claimWork(store, { runnerId: '' }, request())).status, 'invalid-runner');
  equal(store.calls, 0);
});

test('denies a forged runner, any scope mismatch, and a grant at its expiry', async () => {
  const store = new FixtureStore();
  const forged = { ...request(), runnerId: runner.runnerId };
  equal((await claimWork(store, otherRunner, forged)).status, 'denied');
  for (const key of ['workspaceId', 'projectId', 'repoId'] as const) {
    const wrongScope = { ...scope, [key]: 'other' };
    equal((await claimWork(store, runner, { ...request(key), scope: wrongScope })).status, 'denied');
  }
  store.nowMs = 101;
  equal((await claimWork(store, runner, request('expired'))).status, 'denied');
  store.grant = null;
  equal((await claimWork(store, runner, request('no-grant'))).status, 'denied');
  equal(store.workWrites, 0);
  equal(store.work.revision, 3);
});

test('requires the work row to match the granted scope and current revision', async () => {
  const store = new FixtureStore();
  store.work = { ...store.work, scope: { ...scope, repoId: 'repo-b' } };
  equal((await claimWork(store, runner, request('wrong-work-scope'))).status, 'not-found');
  store.work = { ...store.work, scope };
  const stale = request('stale', 2);
  const conflict = { status: 'revision-conflict', requestId: 'stale', expectedRevision: 2, currentRevision: 3 };
  deepStrictEqual(await claimWork(store, runner, stale), conflict);
  equal(store.workWrites, 0);
  equal((await claimWork(store, runner, request())).status, 'claimed');
  equal((await claimWork(store, runner, request('at-current', 4))).status, 'already-claimed');
  deepStrictEqual(await claimWork(store, runner, stale), conflict);
});

test('recovers the original receipt after a lost response and grant expiry', async () => {
  const store = new FixtureStore();
  const lostResponse: WorkClaimStore = {
    async claimAtomically(command) {
      await store.claimAtomically(command);
      throw new Error('response lost');
    },
  };
  const original = request();
  await rejects(claimWork(lostResponse, runner, original), /response lost/);
  store.nowMs = 101;
  deepStrictEqual(await claimWork(store, runner, original), {
    status: 'claimed', requestId: original.requestId, expectedRevision: 3, revision: 4,
  });
  for (const changed of [
    { ...original, expectedRevision: 4 },
    { ...original, workId: 'work-b' },
    { ...original, scope: { ...scope, repoId: 'repo-b' } },
  ]) {
    equal((await claimWork(store, runner, changed)).status, 'request-id-conflict');
  }
  equal((await claimWork(store, otherRunner, original)).status, 'denied');
  equal((await claimWork(store, runner, request('new-after-expiry', 4))).status, 'denied');
  equal(store.workWrites, 1);
  equal(store.journal.size, 2);
});

test('uses one atomic port call per attempt and applies one effect across competing claims', async () => {
  const store = new FixtureStore();
  const [first, duplicate, competitor] = await Promise.all([
    claimWork(store, runner, request()),
    claimWork(store, runner, request()),
    claimWork(store, runner, request('competing-request')),
  ]);
  equal(first.status, 'claimed');
  deepStrictEqual(duplicate, first);
  deepStrictEqual(competitor, {
    status: 'revision-conflict', requestId: 'competing-request', expectedRevision: 3, currentRevision: 4,
  });
  equal(store.calls, 3);
  equal(store.workWrites, 1);
  deepStrictEqual(store.work, { workId: 'work-a', scope, revision: 4, claimedBy: runner.runnerId });
  equal(store.journal.size, 2);
});
