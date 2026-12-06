import { adviseAssignments } from '../local-hub/domain/assignment-advisor.mjs';
import { classifyDelegatedExecutionEvidence } from '../local-hub/domain/delegated-execution-evidence.mjs';
import { applyCorrection } from './correction-queue.mjs';

const taskId = 'fixture-guide-update';
const nowMs = 1_800_000_000_000;
const target = {
  projectId: 'fixture-handbook', repoId: 'fixture-handbook-repo',
  scope: 'docs', intent: 'guide-update',
};
const dependency = {
  id: 'fixture-outline', dependencyIds: [], status: 'completed', revision: 'outline-v1',
  evaluation: { status: 'completed', revision: 'outline-v1', evidenceRef: 'fixture-outline-evaluation' },
};

function agent(id, estimatedMinutes) {
  const roles = Object.keys(estimatedMinutes);
  return {
    id, roles, estimatedMinutes,
    permissions: roles.map(role => ({ projectId: target.projectId, repoId: target.repoId, role })),
    status: 'active', heartbeatMs: nowMs, capacity: 1, inUse: 0,
  };
}

function recommend(role, revision, { originalImplementerIds, requestedBy, agents, approvalRef }) {
  const taskTarget = { ...target, role, revision };
  const { recommendations: [candidate] } = adviseAssignments({
    requestedBy, nowMs, taskIds: [taskId],
    tasks: [dependency, {
      id: taskId, ...taskTarget, status: 'planned', dependencyIds: [dependency.id], originalImplementerIds,
      plan: {
        ...taskTarget, taskId, executionApproved: true,
        approvalRef, intentRef: 'fixture-user-request',
      },
    }],
    agents,
  });
  if (!candidate?.agentId) throw new Error(`合成シナリオの担当候補なし (${role})`);
  return candidate;
}

function checkEvidence(receipt, headSha) {
  const binding = {
    repoId: target.repoId, workId: receipt.taskId, runId: receipt.runId, actorId: receipt.workerId,
    ref: headSha, runnerId: receipt.actorId, workspaceId: 'fixture-workspace',
  };
  const plan = {
    binding, notBefore: nowMs, expiresAt: nowMs + 100,
    beforeTreeHash: 'a'.repeat(64), afterTreeHash: 'b'.repeat(64), reviewedPatchDigest: 'c'.repeat(64),
    checks: { test: ['node', '--test', 'fixture-guide.test.mjs'] },
  };
  // These model a trusted observer's receipts. No command runs in this demo.
  const trees = [
    { kind: 'tree', phase: 'before', receiptId: 'fixture-before', binding, at: nowMs + 10, treeHash: 'a'.repeat(64) },
    {
      kind: 'tree', phase: 'after', receiptId: 'fixture-after', binding, at: nowMs + 20,
      treeHash: 'b'.repeat(64), patchDigest: 'c'.repeat(64),
    },
  ];
  const pass = {
    kind: 'exec', phase: 'test', receiptId: 'fixture-test', binding,
    argv: ['node', '--test', 'fixture-guide.test.mjs'],
    startedAt: nowMs + 30, finishedAt: nowMs + 40, outcome: 'exited', exitCode: 0,
    startTreeHash: 'b'.repeat(64), endTreeHash: 'b'.repeat(64),
  };
  const claim = '変更後のテストは通過しました';
  return {
    binding, claim,
    claimed: classifyDelegatedExecutionEvidence(plan, trees, nowMs + 50),
    observed: classifyDelegatedExecutionEvidence(plan, [...trees, pass], nowMs + 50),
  };
}

function rejected(operation) {
  try {
    operation();
  } catch (error) {
    return error.message;
  }
  throw new Error('合成シナリオで拒否される操作が成功しました');
}

// The worker receives data forwarded by the Runner. This synthetic result makes no Hub calls.
function simulateWorker({ request, workerId, runId }) {
  return {
    taskId: request.taskId, requestId: request.requestId, findingId: request.findingId,
    authorId: workerId, runId, resultId: 'fixture-corrected-submission', headSha: '3'.repeat(40),
  };
}

export function runOrchestrationDryRun({ residentAvailable = true } = {}) {
  const dot = { kind: 'dot', id: 'fixture-dot' };
  const author = agent('fixture-author', { implement: 10, review: 5 });
  const agents = [author, agent('fixture-independent-reviewer', { review: 15 })];
  const locator = { projectId: target.projectId, repositoryId: target.repoId, taskId };
  const current = {
    ...locator, prId: 'fixture-pr', reviewId: 'fixture-original-review',
    reviewedRevision: 1, headSha: '1'.repeat(40), baseSha: '2'.repeat(40),
  };
  const implementer = recommend('implement', current.headSha, {
    requestedBy: dot, agents, approvalRef: 'fixture-plan-implement',
  });
  const reviewer = recommend('review', current.headSha, {
    requestedBy: dot, agents, approvalRef: 'fixture-plan-review', originalImplementerIds: [implementer.agentId],
  });
  const review = {
    ...current, authorId: implementer.agentId, runId: 'fixture-submit-run', fence: 1,
    resultId: 'fixture-submission',
  };
  const ref = { ...locator, requestId: 'fixture-return' };
  const context = (role, id) => ({
    actor: { role, id, scope: current, correctionGrant: true }, review, current,
  });
  const routePolicy = {
    mode: 'mediated', version: 1, residentId: 'fixture-resident', recipientId: 'fixture-orchestrator',
  };
  const human = { ...context('human', 'fixture-owner'), routePolicy };
  const orchestrator = context('orchestrator', routePolicy.recipientId);
  const resident = context('resident', routePolicy.residentId);
  const queued = applyCorrection([], human, {
    ...ref, operation: 'queue', commandId: 'fixture-queue', target: current,
    findingId: 'fixture-finding', feedback: '検証結果を追記してください。',
  });
  const read = { ...ref, operation: 'read' };
  const pending = applyCorrection(queued.state, orchestrator, read).result;
  const releaseFields = {
    ...ref, operation: 'release', recipientId: routePolicy.recipientId, expectedVersion: queued.result.receipt.version,
  };
  const direct = { ...releaseFields, commandId: 'fixture-human-release', mode: 'human_direct' };
  const orchestratorRelease = rejected(() => applyCorrection(queued.state, orchestrator, direct));

  let released;
  if (residentAvailable) {
    const intake = applyCorrection(queued.state, resident, read).result;
    released = applyCorrection(queued.state, resident, {
      ...releaseFields, commandId: 'fixture-resident-release', mode: 'resident', expectedVersion: intake.version,
      note: '変更後のテスト結果を手順の末尾に記載してください。',
    });
  } else {
    // The owner explicitly selects direct release for this waiting request.
    released = applyCorrection(queued.state, human, direct);
  }
  const duplicateRelease = rejected(() => applyCorrection(released.state, human, {
    ...direct, commandId: 'fixture-second-release',
  }));
  const { releaseReceipt } = applyCorrection(released.state, orchestrator, read).result;
  const correctionCandidate = recommend('implement', current.headSha, {
    requestedBy: { kind: 'orchestrator', id: releaseReceipt.recipientId },
    agents: [...agents, agent('fixture-correction-worker', { implement: 8 })],
    approvalRef: 'fixture-plan-correction',
  });
  const assignment = {
    ...ref, target: current, id: 'fixture-correction-assignment', releaseCommandId: releaseReceipt.commandId,
    recipientId: releaseReceipt.recipientId, runnerId: 'fixture-runner', workerId: correctionCandidate.agentId,
    hostId: 'fixture-host', executionAllowed: true,
  };
  const activeRun = {
    ...ref, target: current, assignmentId: assignment.id, runnerId: assignment.runnerId,
    workerId: assignment.workerId, hostId: assignment.hostId, recipientId: assignment.recipientId,
    runId: 'fixture-correction-run', fence: 2, status: 'active',
  };
  const runner = { ...context('runner', assignment.runnerId), assignment, activeRun };
  const runnerCommand = { ...read, runId: activeRun.runId, fence: activeRun.fence };
  const workerContext = { ...runner, actor: { ...runner.actor, role: 'worker', id: assignment.workerId } };
  const workerRead = rejected(() => applyCorrection(released.state, workerContext, runnerCommand));
  const staleRun = rejected(() => applyCorrection(released.state, runner, { ...runnerCommand, fence: review.fence }));
  const runnerRead = applyCorrection(released.state, runner, runnerCommand).result;
  const ackCommand = {
    ...runnerCommand, operation: 'ack', commandId: 'fixture-ack', expectedVersion: runnerRead.version,
  };
  const workerAck = rejected(() => applyCorrection(released.state, workerContext, ackCommand));
  const ack = applyCorrection(released.state, runner, ackCommand);
  const ackReplay = applyCorrection(ack.state, runner, ackCommand).result;

  const workerBrief = structuredClone({
    request: runnerRead.request, addendum: runnerRead.addendum,
    workerId: ack.result.receipt.workerId, runId: ack.result.receipt.runId,
  });
  const submission = simulateWorker(workerBrief);
  const evidence = checkEvidence(ack.result.receipt, submission.headSha);
  if (evidence.observed.status !== 'verified-for-review') throw new Error(evidence.observed.code);
  const nextReview = {
    ...current, ...submission, reviewId: 'fixture-corrected-review',
    reviewedRevision: review.reviewedRevision + 1, status: 'awaiting_human_review',
  };

  return {
    taskId, implementer, reviewer, review, queued: queued.result, pending, release: released.result,
    correctionCandidate, assignment, runnerRead, ack: ack.result, ackReplay, workerBrief, evidence, nextReview,
    attempts: { orchestratorRelease, workerRead, workerAck, staleRun, duplicateRelease },
    approved: false,
  };
}

export function orchestrationSummary({
  taskId, implementer, reviewer, pending, release, ack, evidence, nextReview,
} = runOrchestrationDryRun()) {
  const handoff = release.receipt.mode === 'resident'
    ? '同じタスクの常駐窓口が追記を添えて引き渡し。'
    : '常駐窓口が不在のため、本人役が直接引き渡しを明示。';
  return [
    `タスク ${taskId}（ローカル合成デモ）`,
    `1. 依存先の完了評価を確認。Dot の実装候補は ${implementer.agentId}。`,
    `2. 独立レビュー候補は ${reviewer.agentId}。元の実装者は候補から除外。`,
    `3. 本人役が差し戻し原文を登録（${pending.requestId}）。受付待ちの間、オーケストレーターが見られるのは識別子と状態のみ。`,
    `4. ${handoff}`,
    `5. Runner ${ack.receipt.actorId} が割り当て済みの依頼を取得・受領し、担当 worker ${ack.receipt.workerId} に渡す。`,
    `6. 「${evidence.claim}」という申告の段階では実行証拠が不足（${evidence.claimed.status}）。`,
    `7. 新しい実行の合成レシートを確認（${evidence.observed.status}）。修正版 ${nextReview.resultId} は人の再レビュー待ち。`,
    '次の行動　本人が修正版と実行証拠を確認し、承認可否を判断する。',
    '検証範囲　合成デモのみ。実起動、MCP、ブラウザーでの利用者操作、GitHub 連携は未検証。',
  ].join('\n');
}

if (import.meta.main) {
  const residentAvailable = !process.argv.includes('--human-direct');
  console.log(orchestrationSummary(runOrchestrationDryRun({ residentAvailable })));
}
