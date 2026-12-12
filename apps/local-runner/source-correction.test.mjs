import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { projectSourceCorrectionResult } from '../local-hub/source-correction-result.mjs';
import { CORRECTION_PROFILE, MAX_SOURCE_CORRECTION_DIFF_BYTES, SOURCE_CORRECTION_DIFF_KIND,
  sourceCorrectionDiffEvidence } from './source-correction.mjs';

const scope = { scopeId: 'a'.repeat(64), taskId: 'review-task', repositoryId: '20', prId: '40', number: 7,
  baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) };
const attemptId = `correction:${scope.scopeId}`;
const binding = { taskId: scope.taskId, attemptId, repositoryId: scope.repositoryId, prId: scope.prId,
  number: scope.number, headSha: scope.headSha };
const diff = Buffer.from('-古い文字列\n+架空の修正\n');
const evidence = sourceCorrectionDiffEvidence(diff, SOURCE_CORRECTION_DIFF_KIND);
const { diffArtifact } = evidence;
const receipt = { profile: CORRECTION_PROFILE, binding, ...evidence };
const completed = { taskId: scope.taskId, attemptId, profile: CORRECTION_PROFILE, status: 'completed', receipt };

test('source correction evidence hashes original Git bytes before any text decoding', () => {
  const bytes = Buffer.from([0x2d, 0xff, 0x0a, 0x2b, 0xfe, 0x0a]);
  const expected = createHash('sha256').update(bytes).digest('hex');
  const previous = createHash('sha256').update(bytes.toString('utf8')).digest('hex');
  assert.notEqual(expected, previous);
  assert.deepEqual(sourceCorrectionDiffEvidence(bytes, undefined), { diffSha256: previous });
  const measured = sourceCorrectionDiffEvidence(bytes, SOURCE_CORRECTION_DIFF_KIND);
  bytes.fill(0);
  assert.deepEqual(measured, {
    diffSha256: expected, diffArtifact: { kind: SOURCE_CORRECTION_DIFF_KIND, byteLength: 6, sha256: expected },
  });
});

test('source correction evidence bounds original diff bytes including multi-byte text', () => {
  const maximum = Buffer.from('é'.repeat(MAX_SOURCE_CORRECTION_DIFF_BYTES / 2));
  assert.equal(sourceCorrectionDiffEvidence(maximum, SOURCE_CORRECTION_DIFF_KIND).diffArtifact.byteLength,
    MAX_SOURCE_CORRECTION_DIFF_BYTES);
  assert.equal(sourceCorrectionDiffEvidence(Buffer.concat([maximum, Buffer.from('\n')]), SOURCE_CORRECTION_DIFF_KIND), null);
  assert.equal(sourceCorrectionDiffEvidence(Buffer.alloc(0), SOURCE_CORRECTION_DIFF_KIND), null);
  assert.equal(sourceCorrectionDiffEvidence('a patch string', SOURCE_CORRECTION_DIFF_KIND), null);
  assert.equal(sourceCorrectionDiffEvidence(maximum, 'freeform'), null);
});

test('stored source correction evidence projects bounded metadata without arbitrary content', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE intake (scope TEXT, attempt TEXT) STRICT');
    const stored = { ...completed, receipt: { ...receipt, diffArtifact: { ...diffArtifact, diff: diff.toString() },
      resultLink: 'https://example.invalid', text: 'synthetic private text' } };
    db.prepare('INSERT INTO intake VALUES (?, ?)').run(JSON.stringify(scope), JSON.stringify(stored));
    const row = db.prepare('SELECT scope, attempt FROM intake').get();
    assert.deepEqual(projectSourceCorrectionResult(JSON.parse(row.scope), JSON.parse(row.attempt)), diffArtifact);
  } finally {
    db.close();
  }
});

test('source correction metadata requires a completed typed receipt for the exact attempt and revision', () => {
  assert.equal(projectSourceCorrectionResult({ ...scope, scopeId: 'd'.repeat(64) }, completed), null);
  assert.equal(projectSourceCorrectionResult({ ...scope, headSha: 'd'.repeat(40) }, completed), null);
  assert.equal(projectSourceCorrectionResult({ ...scope, repositoryId: '21' }, completed), null);
  assert.equal(projectSourceCorrectionResult(scope, { ...completed, status: 'pending-verification' }), null);
  assert.equal(projectSourceCorrectionResult(scope, { ...completed, profile: 'fixture-arithmetic' }), null);
  for (const invalid of [
    { ...receipt, diffArtifact: undefined },
    { ...receipt, diffSha256: '0'.repeat(64) },
    { ...receipt, diffArtifact: { ...diffArtifact, kind: 'freeform' } },
    { ...receipt, diffArtifact: { ...diffArtifact, byteLength: MAX_SOURCE_CORRECTION_DIFF_BYTES + 1 } },
    { ...receipt, binding: { ...binding, attemptId: 'correction:another-attempt' } },
  ]) {
    assert.equal(projectSourceCorrectionResult(scope, { ...completed, receipt: invalid }), null);
  }
});
