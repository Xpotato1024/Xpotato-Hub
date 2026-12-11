import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createIntakeCore, createPrivateIntakeReservations } from './intake-core.mjs';

test('fresh SQLite intake reserves the exact displayed version under local proof and continuity', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const intake = createIntakeCore(db);
  const identity = { actorId: 'synthetic-intake-owner', scopeId: 'local-test' };
  const { candidate } = intake.capture({
    ...identity, commandId: 'capture-1', kind: 'self-note', text: 'Check intake setup', sourceRef: null,
  });
  const lookup = { ...identity, candidateId: candidate.candidateId };
  const draft = { title: 'Check intake setup', project: 'Hub', owner: identity.actorId, nextAction: 'Verify' };
  const draftText = JSON.stringify(draft);

  let anchor = { ledgerId: 'synthetic-ledger', restoreEpoch: 'initial-epoch' };
  let restoreProof = Symbol('synthetic continuity proof');
  let activeLeases = 0;
  const ownerProofs = new Map();
  const dependencies = {
    acquireContinuity(proof, target) {
      if (proof !== restoreProof || !isDeepStrictEqual(target, anchor)) return null;
      activeLeases += 1;
      return { state: 'healthy', ...anchor, release() { activeLeases -= 1; } };
    },
    verifyLocalOwner(proof, binding) {
      assert.equal(activeLeases, 1);
      const expected = ownerProofs.get(proof);
      ownerProofs.delete(proof);
      return isDeepStrictEqual(binding, expected);
    },
  };
  let privateIntake = createPrivateIntakeReservations(db, dependencies);
  assert.equal(privateIntake.readDraft(lookup), null);
  assert.equal(intake.prepareSelfNote({ ...lookup, expectedVersion: 0 }, draftText).version, 1);
  const { projection, projectionDigest } = privateIntake.readDraft(lookup);
  assert.deepEqual(projection, { preview: draft, missingFields: [], version: 1 });
  assert.deepEqual(Object.keys(projection.preview), ['project', 'title', 'owner', 'nextAction']);
  assert.match(projectionDigest, /^[a-f0-9]{64}$/);

  const request = {
    ...lookup, ...anchor, expectedVersion: projection.version, projectionDigest, challenge: 'a'.repeat(64),
  };
  function authorize(overrides = {}) {
    const { expectedVersion, ...input } = { ...request, ...overrides };
    const ownerProof = Symbol('synthetic one-use owner verification');
    ownerProofs.set(ownerProof, { role: 'intake-owner', ...input, frozenRevision: expectedVersion });
    return { ...input, expectedVersion, ownerProof, continuityProof: restoreProof };
  }

  assert.throws(() => privateIntake.reserve(authorize({ expectedVersion: 2 })), /intake-draft-display-conflict/);
  assert.throws(() => privateIntake.reserve(authorize({ projectionDigest: '0'.repeat(64) })),
    /intake-draft-display-conflict/);
  assert.equal(db.prepare(`SELECT 1 FROM sqlite_schema
    WHERE name = 'intake_self_note_reservation'`).get(), undefined);

  const first = authorize();
  const reserved = privateIntake.reserve(first);
  assert.equal(reserved.state, 'pending');
  assert.deepEqual(reserved.binding, {
    ...anchor, frozenRevision: 1, projectionDigest,
    taskId: reserved.binding.taskId, commandId: reserved.binding.commandId,
  });
  assert.match(reserved.binding.taskId, /^intake-task-[a-f0-9]{32}$/);
  assert.match(reserved.binding.commandId, /^intake-create-[a-f0-9]{32}$/);
  assert.throws(() => privateIntake.reserve(first), /intake-local-owner-proof-required/);

  privateIntake = createPrivateIntakeReservations(db, dependencies);
  assert.deepEqual(privateIntake.reserve(authorize()), reserved);
  assert.throws(() => privateIntake.reserve(authorize({ challenge: 'b'.repeat(64) })),
    /intake-reservation-conflict/);
  assert.equal(privateIntake.reserve(authorize({ actorId: 'another-owner' })), null);
  assert.throws(() => intake.prepareSelfNote({ ...lookup, expectedVersion: 1 }, draftText),
    /intake-draft-reserved/);
  assert.throws(() => intake.prepareSelfNote({ ...lookup, expectedVersion: 1 },
    JSON.stringify({ ...draft, title: 'Edited' })), /intake-draft-reserved/);
  assert.deepEqual(privateIntake.readDraft(lookup), { projection, projectionDigest });

  const stale = authorize();
  anchor = { ...anchor, restoreEpoch: 'after-restore' };
  restoreProof = Symbol('post-restore synthetic continuity proof');
  assert.throws(() => privateIntake.reserve(stale), /intake-continuity-required/);
  assert.throws(() => privateIntake.reserve(authorize(anchor)), /intake-reservation-conflict/);
  const row = db.prepare('SELECT taskId, commandId, restoreEpoch FROM intake_self_note_reservation').get();
  assert.deepEqual({ ...row }, {
    taskId: reserved.binding.taskId, commandId: reserved.binding.commandId, restoreEpoch: 'initial-epoch',
  });
  assert.equal(activeLeases, 0);
});
