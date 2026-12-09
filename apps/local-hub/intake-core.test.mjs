import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createIntakeCore, readIntakeSelfNote } from './intake-core.mjs';

const selfNote = {
  actorId: 'owner', commandId: 'cmd-1', scopeId: 'inbox:personal',
  kind: 'self-note', text: '初回設定の案内を一枚だけ直す', sourceRef: null,
};
const sharedText = {
  actorId: 'owner', commandId: 'cmd-2', scopeId: 'class:fluid',
  kind: 'shared-text', text: '次回までに圧力勾配を使って解いて提出\r\n', sourceRef: 'local:class-export-1',
};

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, intake: createIntakeCore(db) };
}

test('the manual note lookup matches candidate, scope, actor receipt, and kind', t => {
  const { db, intake } = setup(t);
  const saved = intake.capture(selfNote);
  const shared = intake.capture({ ...sharedText, scopeId: selfNote.scopeId });
  const lookup = {
    actorId: selfNote.actorId, scopeId: selfNote.scopeId, candidateId: saved.candidate.candidateId,
  };
  assert.deepEqual(readIntakeSelfNote(db, lookup), saved);
  assert.equal(readIntakeSelfNote(db, { ...lookup, actorId: 'other-owner' }), null);
  assert.equal(readIntakeSelfNote(db, { ...lookup, scopeId: 'class:other' }), null);
  assert.equal(readIntakeSelfNote(db, { ...lookup, candidateId: shared.candidate.candidateId }), null);
  assert.equal(readIntakeSelfNote(db, { ...lookup, candidateId: 'a'.repeat(64) }), null);
  assert.throws(() => readIntakeSelfNote(db, { ...lookup, candidateId: '../outside' }), {
    message: 'invalid-intake-lookup', status: 400,
  });
});

test('self-note replays across core instances without merging separate commands or actors', t => {
  const { db, intake } = setup(t);
  const first = intake.capture(selfNote);
  assert.equal(first.candidate.excerpt, selfNote.text);
  assert.equal(Object.hasOwn(first.candidate, 'sourceRef'), false);
  assert.deepEqual(createIntakeCore(db).capture({ ...selfNote }), first);
  assert.notEqual(intake.capture({ ...selfNote, commandId: 'cmd-3' }).candidate.candidateId, first.candidate.candidateId);
  assert.notEqual(intake.capture({ ...selfNote, actorId: 'other-owner' }).candidate.candidateId, first.candidate.candidateId);
});

test('shared text deduplicates exact UTF-8 in scope without returning either actor’s source reference', t => {
  const { db, intake } = setup(t);
  const first = intake.capture(sharedText);
  assert.deepEqual(first, { candidate: {
    candidateId: first.candidate.candidateId,
    scopeId: sharedText.scopeId,
    kind: sharedText.kind,
    sourceSha256: createHash('sha256').update(sharedText.text, 'utf8').digest('hex'),
    excerpt: null,
  } });

  const duplicate = { ...sharedText, commandId: 'cmd-4', sourceRef: 'local:class-export-2' };
  const otherActor = { ...sharedText, actorId: 'importer', sourceRef: 'local:importer-export' };
  assert.deepEqual(intake.capture(duplicate), first);
  assert.deepEqual(intake.capture(otherActor), first);
  const reopened = createIntakeCore(db);
  for (const request of [sharedText, duplicate, otherActor]) {
    assert.deepEqual(reopened.capture(request), first);
  }
  assert.equal(db.prepare('SELECT sourceRef FROM intake_capture_candidate').get().sourceRef, sharedText.sourceRef);
  assert.equal(db.prepare('SELECT count(*) AS total FROM intake_capture_candidate').get().total, 1);
  assert.equal(db.prepare('SELECT count(*) AS total FROM intake_capture_receipt').get().total, 3);

  const anotherScope = intake.capture({ ...sharedText, commandId: 'cmd-5', scopeId: 'class:another' });
  const differentBytes = intake.capture({ ...sharedText, commandId: 'cmd-6', text: sharedText.text.replace('\r\n', '\n') });
  assert.notEqual(anotherScope.candidate.candidateId, first.candidate.candidateId);
  assert.notEqual(differentBytes.candidate.candidateId, first.candidate.candidateId);
});

test('a reused command rejects changes to text, scope, kind or source reference', t => {
  const { db, intake } = setup(t);
  const original = intake.capture(sharedText);
  for (const changes of [
    { text: '補足資料' }, { scopeId: 'class:other' },
    { kind: 'self-note', text: '補足資料', sourceRef: null }, { sourceRef: 'local:replacement' },
  ]) {
    assert.throws(() => intake.capture({ ...sharedText, ...changes }), {
      message: 'intake-command-conflict', status: 409,
    });
  }
  assert.equal(db.prepare('SELECT count(*) AS total FROM intake_capture_candidate').get().total, 1);
  assert.deepEqual(intake.capture(sharedText), original);
});

test('malformed records leave both tables empty', t => {
  const { db, intake } = setup(t);
  const { sourceRef: omitted, ...missingField } = selfNote;
  for (const value of [null, missingField, { ...selfNote, finalDue: '2026-12-08' },
    { ...selfNote, actorId: 'owner\n' }, { ...selfNote, kind: 'automatic-import' },
    { ...selfNote, text: ' ' }, { ...selfNote, text: '\ud800' }, { ...selfNote, text: 'a\0b' },
    { ...selfNote, text: 'first\nsecond' }, { ...selfNote, text: 'a'.repeat(501) },
    { ...sharedText, sourceRef: null }, { ...sharedText, sourceRef: '../raw.txt' },
  ]) {
    assert.throws(() => intake.capture(value), { message: 'invalid-intake-capture', status: 400 });
  }
  assert.equal(db.prepare('SELECT count(*) AS total FROM intake_capture_candidate').get().total, 0);
  assert.equal(db.prepare('SELECT count(*) AS total FROM intake_capture_receipt').get().total, 0);
});

test('UTF-8 byte limits accept the boundary and reject one extra byte for each kind', t => {
  const { db, intake } = setup(t);
  for (const [request, maxBytes] of [[selfNote, 500], [sharedText, 1_048_576]]) {
    const atLimit = { ...request, text: 'あ'.repeat(Math.floor(maxBytes / 3)) + 'a'.repeat(maxBytes % 3) };
    const overLimit = { ...atLimit, text: `${atLimit.text}b` };
    assert.equal(Buffer.byteLength(atLimit.text, 'utf8'), maxBytes);
    assert.ok(overLimit.text.length < maxBytes);
    assert.throws(() => intake.capture(overLimit), { message: 'invalid-intake-capture', status: 400 });
    assert.equal(intake.capture(atLimit).candidate.kind, request.kind);
  }
  assert.equal(db.prepare('SELECT count(*) AS total FROM intake_capture_candidate').get().total, 2);
  assert.equal(db.prepare('SELECT count(*) AS total FROM intake_capture_receipt').get().total, 2);
});

test('a failed receipt write rolls back the new candidate and allows retry', t => {
  const { db, intake } = setup(t);
  db.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON intake_capture_receipt
    BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END;`);
  assert.throws(() => intake.capture(selfNote), /fixture receipt failure/);
  assert.equal(db.prepare('SELECT count(*) AS total FROM intake_capture_candidate').get().total, 0);
  db.exec('DROP TRIGGER fail_receipt');
  assert.equal(intake.capture(selfNote).candidate.excerpt, selfNote.text);
});

test('a receipt pointing to a different candidate is rejected', t => {
  const { db, intake } = setup(t);
  intake.capture(selfNote);
  const other = intake.capture({ ...selfNote, commandId: 'cmd-7' });
  db.prepare('UPDATE intake_capture_receipt SET candidateId = ? WHERE commandId = ?')
    .run(other.candidate.candidateId, selfNote.commandId);
  assert.throws(() => intake.capture(selfNote), { message: 'intake-candidate-conflict', status: 409 });
});
