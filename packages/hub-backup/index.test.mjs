import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { applyImport, exportBackup, planImport } from './index.mjs';

const snapshot = {
  workspaceId: 'workspace-1',
  claimIds: ['claim-1'],
  approvals: [{ approvalId: 'approval-1', claimId: 'claim-1' }],
  journal: [{ receiptId: 'receipt-1', recordedAt: '2026-01-01T00:00:00.000Z', outcome: 'succeeded' }],
};

function memoryStore() {
  let state = null;
  let generation = 0;
  let writes = 0;
  return {
    readTarget: () => ({ empty: state === null, generation }),
    replaceIfEmpty({ expectedGeneration, replacement }) {
      if (state !== null || generation !== expectedGeneration) return false;
      state = replacement;
      generation += 1;
      writes += 1;
      return true;
    },
    advanceGeneration: () => { generation += 1; },
    inspect: () => ({ state, generation, writes }),
  };
}

// The export already sorts nested keys. Re-sign an edited payload to exercise schema checks
// independently of stale-digest rejection.
function withEditedPayload(text, edit) {
  const { format, payload, version } = JSON.parse(text);
  edit(payload);
  const body = { format, payload, version };
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return JSON.stringify({ digest, ...body });
}

test('exports canonical JSON regardless of property insertion order and restores only reconciliation data', async () => {
  const text = exportBackup(snapshot);
  const { journal, approvals, claimIds, workspaceId } = snapshot;
  assert.equal(text, exportBackup({ journal, approvals, claimIds, workspaceId }));
  const envelope = JSON.parse(text);
  assert.deepEqual(Object.keys(envelope), ['digest', 'format', 'payload', 'version']);
  const { digest, ...body } = envelope;
  assert.equal(digest, createHash('sha256').update(JSON.stringify(body)).digest('hex'));

  const store = memoryStore();
  const plan = await planImport(text, store);
  assert.deepEqual(store.inspect(), { state: null, generation: 0, writes: 0 });
  await applyImport(plan);
  assert.deepEqual(store.inspect(), {
    state: {
      workspaceId,
      reconciliation: {
        claimIds,
        approvals,
        journal: [{ ...journal[0], kind: 'historical-receipt' }],
      },
    },
    generation: 1,
    writes: 1,
  });
  await assert.rejects(applyImport(plan), /consumed import plan/);
  await assert.rejects(applyImport({}), /Invalid or consumed import plan/);
  await assert.rejects(planImport(text, store), /target is not empty/);
  assert.equal(store.inspect().writes, 1);
});

test('rejects truncated, incomplete, unsupported, oversized, tampered and ambiguous input before target access', async () => {
  const text = exportBackup(snapshot);
  const store = {
    readTarget: () => assert.fail('Invalid backup accessed the target'),
    replaceIfEmpty: () => assert.fail('Invalid backup reached replacement'),
  };
  const cases = [
    [text.slice(0, -1), SyntaxError],
    [withEditedPayload(text, (payload) => { delete payload.journal; }), /schema/],
    [text.replace('"version":1', '"version":2'), /Unsupported backup format/],
    [text.replace('hub-workspace-logical', 'other-format'), /Unsupported backup format/],
    ['あ'.repeat(100_000), /size limit/],
    [text.replace('workspace-1', 'workspace-2'), /digest mismatch/],
    [text.replace('"version":1', '"version":1,"version":1'), /must be canonical/],
    [text.replace('"version":1', '"unknown":null,"version":1'), /schema/],
    [withEditedPayload(text, (payload) => { payload.journal[0].recordedAt = '2026-02-30T00:00:00.000Z'; }), /historical journal receipt/],
  ];
  for (const [input, error] of cases) await assert.rejects(planImport(input, store), error);
});

test('enforces the record limits, normalized IDs and reference integrity', () => {
  const idAtLimit = 'a'.repeat(64);
  assert.doesNotThrow(() => exportBackup({ ...snapshot, workspaceId: idAtLimit }));
  assert.throws(() => exportBackup({ ...snapshot, workspaceId: `${idAtLimit}a` }), /normalized backup ID/);
  assert.throws(() => exportBackup({ ...snapshot, workspaceId: 'Workspace-1' }), /normalized backup ID/);
  assert.throws(() => exportBackup({ ...snapshot, workspaceId: 'workspace-1\n' }), /normalized backup ID/);
  assert.throws(() => exportBackup({ ...snapshot, claimIds: ['claim-1', 'claim-1'] }), /Duplicate backup ID/);
  assert.throws(() => exportBackup({ ...snapshot, claimIds: [] }), /Unknown approval claim ID/);
  assert.throws(() => exportBackup({ ...snapshot, journal: Array(513).fill(snapshot.journal[0]) }), /record count/);
  assert.throws(() => exportBackup({ ...snapshot, journal: [{ ...snapshot.journal[0], outcome: 'running' }] }), /historical journal receipt/);
  assert.throws(() => exportBackup({ ...snapshot, journal: [{ ...snapshot.journal[0], token: 'synthetic' }] }), /schema/);
});

test('rejects operational fields on both sides of the format boundary', async () => {
  const text = exportBackup(snapshot);
  const store = memoryStore();
  for (const field of ['permits', 'grants', 'leases', 'runningJobs', 'connectionCredentials', 'queuedDeliveries']) {
    assert.throws(() => exportBackup({ ...snapshot, [field]: [] }), /schema/);
    await assert.rejects(planImport(withEditedPayload(text, (payload) => { payload[field] = []; }), store), /schema/);
  }
  assert.deepEqual(store.inspect(), { state: null, generation: 0, writes: 0 });
});

test('rejects a stale generation even when the target is still empty', async () => {
  const store = memoryStore();
  const text = exportBackup(snapshot);
  const stale = await planImport(text, store);
  store.advanceGeneration();
  await assert.rejects(applyImport(stale), /target changed/);
  assert.deepEqual(store.inspect(), { state: null, generation: 1, writes: 0 });
  await applyImport(await planImport(text, store));
  assert.equal(store.inspect().writes, 1);
});

test('only one competing plan can atomically replace the empty target', async () => {
  const store = memoryStore();
  const first = await planImport(exportBackup(snapshot), store);
  const second = await planImport(exportBackup({ ...snapshot, workspaceId: 'workspace-2' }), store);
  const results = await Promise.allSettled([applyImport(first), applyImport(second)]);
  assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected']);
  assert.match(results[1].reason.message, /target changed/);
  assert.equal(store.inspect().writes, 1);
  assert.equal(store.inspect().state.workspaceId, 'workspace-1');
});

test('historical receipts, claims and approvals cannot feed the synthetic executor', async () => {
  const store = memoryStore();
  await applyImport(await planImport(exportBackup(snapshot), store));
  const { reconciliation } = store.inspect().state;
  const freshPermit = { receiptId: snapshot.journal[0].receiptId };
  const livePermits = new WeakSet([freshPermit]);
  let executions = 0;
  function execute(permit) {
    if (!livePermits.delete(permit)) throw new Error('Live permit required');
    executions += 1;
  }
  for (const input of [...reconciliation.journal, ...reconciliation.claimIds, ...reconciliation.approvals]) {
    assert.throws(() => execute(input), /Live permit required/);
  }
  assert.equal(executions, 0);
  execute(freshPermit);
  assert.equal(executions, 1);
});
