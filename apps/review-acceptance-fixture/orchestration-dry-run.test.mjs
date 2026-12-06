import assert from 'node:assert/strict';
import test from 'node:test';
import { orchestrationSummary, runOrchestrationDryRun } from './orchestration-dry-run.mjs';

const originalFeedback = '検証結果を追記してください。';
const residentNote = '変更後のテスト結果を手順の末尾に記載してください。';

for (const residentAvailable of [true, false]) {
  const mode = residentAvailable ? 'resident' : 'human_direct';
  test(`同じタスクの差し戻しを一度だけ引き渡し、Runner が取得・受領する (${mode})`, () => {
    const result = runOrchestrationDryRun({ residentAvailable });
    const { taskId, implementer, reviewer, review, queued, pending, release, assignment,
      runnerRead, ack, workerBrief, evidence, nextReview } = result;
    assert.equal(taskId, 'fixture-guide-update');
    assert.equal(implementer.agentId, 'fixture-author');
    assert.equal(reviewer.agentId, 'fixture-independent-reviewer');
    assert.deepEqual(reviewer.candidates.find(candidate => candidate.agentId === implementer.agentId), {
      agentId: implementer.agentId, reason: 'review-conflict',
    });
    assert.equal(queued.state, 'awaiting_intake');
    assert.equal(queued.receipt.version, 1);
    assert.deepEqual(pending, {
      projectId: review.projectId, repositoryId: review.repositoryId, taskId,
      requestId: queued.receipt.requestId, state: 'awaiting_intake',
    });
    assert.deepEqual(result.attempts, {
      orchestratorRelease: 'request unavailable',
      workerRead: 'request unavailable',
      workerAck: 'request unavailable',
      staleRun: 'request unavailable',
      duplicateRelease: 'request version conflict',
    });
    assert.equal(release.state, 'released');
    assert.equal(release.receipt.version, 2);
    assert.equal(release.receipt.mode, mode);
    assert.equal(release.receipt.actorId, residentAvailable ? 'fixture-resident' : 'fixture-owner');
    assert.equal(assignment.releaseCommandId, release.receipt.commandId);
    assert.equal(assignment.recipientId, release.receipt.recipientId);
    assert.equal(result.correctionCandidate.agentId, assignment.workerId);
    assert.notEqual(assignment.workerId, review.authorId);
    assert.equal(runnerRead.state, 'released');
    assert.equal(runnerRead.acknowledgementReceipt, null);
    assert.deepEqual(runnerRead.releaseReceipt, release.receipt);
    assert.deepEqual(runnerRead.request.review, review);
    assert.equal(runnerRead.request.reviewerId, 'fixture-owner');
    assert.equal(runnerRead.request.feedback, originalFeedback);
    assert.deepEqual(runnerRead.addendum, residentAvailable
      ? { text: residentNote, actorId: 'fixture-resident', role: 'resident' }
      : null);

    assert.equal(ack.state, 'acknowledged');
    assert.equal(ack.receipt.version, 3);
    assert.equal(ack.receipt.actorId, assignment.runnerId);
    assert.equal(ack.receipt.assignmentId, assignment.id);
    assert.equal(ack.receipt.workerId, assignment.workerId);
    assert.equal(ack.receipt.hostId, assignment.hostId);
    assert.notEqual(ack.receipt.runId, review.runId);
    assert.ok(ack.receipt.fence > review.fence);
    assert.deepEqual(result.ackReplay, ack);
    assert.deepEqual(workerBrief, {
      request: runnerRead.request, addendum: runnerRead.addendum,
      workerId: assignment.workerId, runId: ack.receipt.runId,
    });
    for (const stage of [implementer, reviewer, review, queued.receipt, release.receipt, assignment,
      runnerRead.request, ack.receipt, nextReview]) {
      assert.equal(stage.taskId, taskId);
    }
    for (const stage of [release.receipt, assignment, runnerRead.request, ack.receipt, nextReview]) {
      assert.equal(stage.requestId, queued.receipt.requestId);
    }
    assert.equal(evidence.binding.actorId, ack.receipt.workerId);
    assert.equal(evidence.binding.runnerId, ack.receipt.actorId);
    assert.equal(evidence.binding.runId, ack.receipt.runId);
  });
}

test('新しい実行証拠が揃っても、差し戻しにひもづく修正版は人の再レビューを待つ', () => {
  const { evidence, review, ack, nextReview, workerBrief, approved } = runOrchestrationDryRun();
  assert.deepEqual(evidence.claimed, { status: 'missing', code: 'TEST_RECEIPT_MISSING' });
  assert.deepEqual(evidence.observed, { status: 'verified-for-review', code: 'EVIDENCE_VERIFIED' });
  assert.equal(nextReview.status, 'awaiting_human_review');
  assert.notEqual(nextReview.reviewId, review.reviewId);
  assert.equal(nextReview.reviewedRevision, review.reviewedRevision + 1);
  assert.equal(nextReview.baseSha, review.baseSha);
  assert.notEqual(nextReview.headSha, review.headSha);
  assert.equal(nextReview.headSha, evidence.binding.ref);
  assert.equal(nextReview.findingId, workerBrief.request.findingId);
  assert.equal(nextReview.runId, ack.receipt.runId);
  assert.equal(nextReview.authorId, ack.receipt.workerId);
  assert.notEqual(nextReview.resultId, review.resultId);
  assert.equal(approved, false);
});

test('デモの表示で受付待ち、引き渡し、受領、再レビュー待ちと実接続の範囲を示す', () => {
  for (const residentAvailable of [true, false]) {
    const summary = orchestrationSummary(runOrchestrationDryRun({ residentAvailable }));
    assert.match(summary, /受付待ち.*識別子と状態/);
    assert.match(summary, residentAvailable ? /常駐窓口.*引き渡し/ : /本人.*直接引き渡し/);
    assert.match(summary, /Runner.*取得・受領/);
    assert.match(summary, /証拠が不足.*missing/);
    assert.match(summary, /verified-for-review.*人の再レビュー待ち/);
    assert.match(summary, /実起動.*MCP.*ブラウザー.*GitHub/);
  }
});
