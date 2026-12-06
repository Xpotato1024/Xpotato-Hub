import { classifyDelegatedExecutionEvidence } from '../domain/delegated-execution-evidence.mjs';
import { approvedPlanDigest, digest, evidenceBasis, evidencePolicy, fail, requireCurrentEvidence } from '../domain/workflow.mjs';
import { transaction } from './store.mjs';

function currentRun(data, taskId, runId) {
  const task = data.tasks.find(row => row.id === taskId);
  const item = data.workflow?.items.find(row => row.taskId === taskId);
  const run = item?.runs.at(-1);
  if (!task || item?.evidencePolicy !== evidencePolicy || !run || run.id !== runId || run.reconciledAt) {
    fail('現在のパイロット試行が一致しません', 409);
  }
  return { task, item, run };
}

function change({ task, item }, before, operation, at, receipt) {
  item.updatedAt = at;
  return { at, receipt, before: task, after: task, executionBefore: before, executionAfter: item,
    taskId: task.id, eventName: 'hub.execution.changed', actorId: 'local-evidence-host', operation,
    reason: operation === 'evidence.approve' ? 'ホストが試行の証拠計画を承認' : 'ホスト観測を照合し本人確認待ちに更新' };
}

// Composition root only. Grant these methods exclusively to the trusted local host.
// readCurrent returns an independently measured, synchronous snapshot of the run.
export function createLocalEvidencePilot({ dataPath, readCurrent }) {
  if (!dataPath || typeof readCurrent !== 'function') throw new TypeError('dataPath と readCurrent が必要です');
  return Object.freeze({
    async approve({ revision, taskId, runId, repoId, ref, runnerId, workspaceId, expiresAt,
      beforeTreeHash, afterTreeHash, reviewedPatchDigest, checks, baselineExit, testCriterion, expectedNodeTest }) {
      const approvedChecks = structuredClone(checks);
      const approvedNodeTest = structuredClone(expectedNodeTest);
      return transaction(dataPath, data => {
        const now = Date.now();
        const context = currentRun(data, taskId, runId);
        const { task, item, run } = context;
        if (revision !== data.revision || !item.executionApproved || run.evidenceBasis !== evidenceBasis(task, item) || run.result ||
            run.evidenceApproval || expiresAt > Date.parse(run.leaseUntil)) fail('現行の実行許可・revision・leaseに合う未承認の計画が必要です', 409);
        const plan = {
          binding: { repoId, workId: taskId, runId, ref, runnerId, workspaceId, actorId: run.actor.id },
          notBefore: now, expiresAt, beforeTreeHash, afterTreeHash, reviewedPatchDigest, checks: approvedChecks,
          ...(baselineExit === undefined ? {} : { baselineExit }),
          ...(testCriterion === undefined ? {} : { testCriterion }),
          ...(approvedNodeTest === undefined ? {} : { expectedNodeTest: approvedNodeTest })
        };
        if (classifyDelegatedExecutionEvidence(plan, [], now).code !== 'BEFORE_TREE_MISSING' ||
            JSON.stringify(plan).length > 16000) fail('証拠計画の形式が不正です');
        const before = structuredClone(item);
        const approval = { plan, basis: run.evidenceBasis, verification: null };
        approval.planDigest = approvedPlanDigest(approval);
        run.evidenceApproval = approval;
        return change(context, before, 'evidence.approve', new Date(now).toISOString(), { planDigest: approval.planDigest });
      });
    },

    async submit({ taskId, runId, planDigest, receipts }) {
      const observed = structuredClone(receipts);
      if (!Array.isArray(observed) || observed.length > 5 || JSON.stringify(observed).length > 32000) {
        fail('観測レシートの形式が不正です');
      }
      return transaction(dataPath, data => {
        const context = currentRun(data, taskId, runId);
        const { task, item, run } = context;
        const approval = run.evidenceApproval;
        if (!approval || planDigest !== approval.planDigest || approval.basis !== evidenceBasis(task, item)) fail('現在の証拠計画・承認根拠が一致しません', 409);
        const hash = digest(observed);
        if (approval.verification) {
          if (approval.verification.digest !== hash) fail('同じ計画に異なる観測がすでに登録されています', 409);
          return { replay: true, receipt: { planDigest, evidenceDigest: hash } };
        }
        if (item.state !== 'evidence-pending') fail('成功申告の証拠待ちが必要です', 409);
        const now = Date.now();
        requireCurrentEvidence(task, item, run, now, readCurrent);
        const result = classifyDelegatedExecutionEvidence(approval.plan, observed, now);
        if (result.status !== 'verified-for-review') fail(result.code, 409);
        const before = structuredClone(item);
        approval.verification = { receipts: observed, digest: hash, at: now };
        item.state = 'evidence-review';
        item.waiting = { kind: 'verification', reason: '観測証拠を照合済み。本人による結果確認待ち' };
        return change(context, before, 'evidence.verify', new Date(now).toISOString(), { planDigest, evidenceDigest: hash });
      });
    },

    // Inject only into the local Web server, alongside host operator authorization.
    readCurrent
  });
}
