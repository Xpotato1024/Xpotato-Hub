import { adviseAssignments } from '../local-hub/domain/assignment-advisor.mjs';
import { classifyDelegatedExecutionEvidence } from '../local-hub/domain/delegated-execution-evidence.mjs';
import { applyCorrection } from './correction-queue.mjs';

const taskId = 'fixture-guide-update';
const nowMs = 1_800_000_000_000;
const target = {
  projectId: 'fixture-handbook', repoId: 'fixture/handbook',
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

function recommend(role, revision, originalImplementerIds) {
  const taskTarget = { ...target, role, revision };
  const { recommendations: [candidate] } = adviseAssignments({
    requestedBy: { kind: 'dot', id: 'fixture-dot' }, nowMs, taskIds: [taskId],
    tasks: [dependency, {
      id: taskId, ...taskTarget, status: 'planned', dependencyIds: [dependency.id], originalImplementerIds,
      plan: {
        ...taskTarget, taskId, executionApproved: true,
        approvalRef: `fixture-plan-${role}`, intentRef: 'fixture-user-request',
      },
    }],
    agents: [
      agent('fixture-author', { implement: 10, review: 5 }),
      agent('fixture-independent-reviewer', { review: 15 }),
    ],
  });
  if (!candidate?.agentId) throw new Error(`合成シナリオの担当候補なし (${role})`);
  return candidate;
}

function checkEvidence(receipt) {
  const binding = {
    repoId: target.repoId, workId: receipt.taskId, runId: receipt.runId, actorId: receipt.actorId,
    ref: 'fixture-guide-v2', runnerId: 'fixture-runner', workspaceId: 'fixture-workspace',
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

export function runOrchestrationDryRun() {
  const implementer = recommend('implement', 'fixture-guide-v1');
  const reviewer = recommend('review', 'fixture-guide-v1', [implementer.agentId]);
  const current = { reviewedRevision: 1, headSha: '1'.repeat(40) };
  const review = {
    ...current, taskId: reviewer.taskId, authorId: implementer.agentId, runId: 'fixture-submit-run', fence: 1,
    result: { id: 'fixture-submission', summary: '利用手順の初稿' },
  };
  const request = { taskId: review.taskId, requestId: 'fixture-return' };
  const queued = applyCorrection([], {
    actor: { kind: 'human', id: 'fixture-owner', taskId: review.taskId }, review, current,
  }, {
    ...request, ...current, operation: 'queue', feedback: '検証結果を追記してください。',
  });

  const actor = { kind: 'codex', id: review.authorId, taskId: review.taskId, correctionGrant: true };
  const activeRun = { taskId: actor.taskId, actorId: actor.id, runId: 'fixture-correction-run', fence: 2 };
  const context = { actor, activeRun, review, current };
  const command = { ...request, runId: activeRun.runId, fence: activeRun.fence };
  const read = applyCorrection(queued.state, context, { ...command, operation: 'read' });
  const ack = applyCorrection(read.state, context, { ...command, operation: 'ack' });

  return {
    taskId, implementer, reviewer, review, grant: actor,
    queued: { ...queued.result, receipt: queued.state[0].receipt },
    read: read.result, ack: ack.result, evidence: checkEvidence(ack.result.receipt),
    approved: false,
  };
}

export function orchestrationSummary({
  taskId, implementer, reviewer, queued, ack, evidence, approved,
} = runOrchestrationDryRun()) {
  return [
    `タスク ${taskId}（ローカル合成デモ）`,
    `1. 依存先の完了評価を確認。Dot の実装候補は ${implementer.agentId}。`,
    `2. 独立レビュー候補は ${reviewer.agentId}。元の実装者は候補から除外。`,
    `3. 本人役が同じタスクを差し戻し。キュー登録済み（${queued.requestId}）、${queued.receipt === null ? '未受領' : '受領済み'}。`,
    `4. 明示の修正許可後、元の実装者 ${ack.receipt.actorId} が新しい実行 ${ack.receipt.runId} で読み取り、受領を記録。`,
    `5. 「${evidence.claim}」という申告の段階では実行証拠が不足（${evidence.claimed.status}）。`,
    `6. 変更後の合成テストレシートが完全一致し、レビュー用の実行証拠を確認（${evidence.observed.status}）。レビュー承認は${approved ? '済み' : '保留中'}。`,
    '次の行動　本人が修正版と実行証拠を確認し、承認可否を判断する。',
  ].join('\n');
}

if (import.meta.main) console.log(orchestrationSummary());
