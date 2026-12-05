import assert from 'node:assert/strict';
import test from 'node:test';
import { orchestrationSummary, runOrchestrationDryRun } from './orchestration-dry-run.mjs';

test('同じタスクを独立レビューから元の実装者の修正実行まで引き継ぐ', () => {
  const { taskId, implementer, reviewer, review, grant, queued, read, ack, evidence } = runOrchestrationDryRun();
  assert.equal(taskId, 'fixture-guide-update');
  assert.equal(implementer.agentId, 'fixture-author');
  assert.equal(reviewer.agentId, 'fixture-independent-reviewer');
  assert.deepEqual(reviewer.candidates.find(candidate => candidate.agentId === implementer.agentId), {
    agentId: implementer.agentId, reason: 'review-conflict',
  });

  for (const stage of [implementer, reviewer, review, grant, queued, read.request, ack.receipt]) {
    assert.equal(stage.taskId, taskId);
  }
  assert.equal(evidence.binding.workId, taskId);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.receipt, null);
  assert.equal(read.status, 'available');
  assert.equal(read.request.requestId, queued.requestId);
  assert.equal(read.request.reviewerId, 'fixture-owner');
  assert.deepEqual(read.request.review, review);
  assert.equal(read.receipt, null);

  assert.equal(grant.correctionGrant, true);
  assert.equal(ack.status, 'acknowledged');
  assert.equal(ack.receipt.requestId, queued.requestId);
  assert.equal(ack.receipt.actorId, implementer.agentId);
  assert.equal(ack.receipt.actorId, grant.id);
  assert.notEqual(ack.receipt.runId, review.runId);
  assert.ok(ack.receipt.fence > review.fence);
  assert.equal(evidence.binding.actorId, ack.receipt.actorId);
  assert.equal(evidence.binding.runId, ack.receipt.runId);
});

test('申告のみの証拠不足、実行証拠の確認、レビュー承認を区別する', () => {
  const result = runOrchestrationDryRun();
  assert.deepEqual(result.evidence.claimed, { status: 'missing', code: 'TEST_RECEIPT_MISSING' });
  assert.deepEqual(result.evidence.observed, { status: 'verified-for-review', code: 'EVIDENCE_VERIFIED' });
  assert.equal(result.approved, false);

  const lines = orchestrationSummary(result).split('\n');
  assert.match(lines[3], /キュー登録済み.*未受領/);
  assert.match(lines[4], /受領を記録/);
  assert.match(lines[5], /証拠が不足.*missing/);
  assert.match(lines[6], /verified-for-review.*レビュー承認は保留中/);
  assert.match(lines[7], /^次の行動　本人が修正版と実行証拠を確認/);
});
