import { isAbsolute } from 'node:path';
import { classifyDelegatedExecutionEvidence } from '../domain/delegated-execution-evidence.mjs';
import { digest, fail, localHuman, pilotWaitingReason, pilotVerifiedReason } from '../domain/workflow.mjs';
import { transaction } from './store.mjs';

const blocked = code => ({ status: 'blocked', code });

const nodeTestCriterion = 'node-test-summary-v1';

function validNodeTestIdentity(value) {
  return value && Object.keys(value).length === 2 && Object.hasOwn(value, 'file') && Object.hasOwn(value, 'name') &&
    typeof value.file === 'string' && isAbsolute(value.file) && !value.file.includes('\0') &&
    typeof value.name === 'string' && value.name.trim() !== '' && !isAbsolute(value.name) && !value.name.includes('\0');
}

function classifyNodeTest(receipt, expected) {
  if (!Object.hasOwn(receipt, 'nodeTestSummary')) return { status: 'missing', code: 'NODE_TEST_SUMMARY_MISSING' };
  const { success, counts } = receipt.nodeTestSummary ?? {};
  const { tests, passed, failed, cancelled, skipped, todo } = counts ?? {};
  if (typeof success !== 'boolean' ||
      ![tests, passed, failed, cancelled, skipped, todo].every(count => Number.isSafeInteger(count) && count >= 0) ||
      tests !== passed + failed + cancelled + skipped + todo) {
    return { status: 'blocked', code: 'INVALID_NODE_TEST_SUMMARY' };
  }
  if (!success || failed !== 0 || cancelled !== 0) return { status: 'failed', code: 'NODE_TEST_FAILED' };
  if (passed === 0) return { status: 'failed', code: 'NODE_TEST_NO_PASS' };
  if (!Object.hasOwn(receipt, 'nodeTestPass')) return { status: 'missing', code: 'NODE_TEST_PASS_MISSING' };
  const pass = receipt.nodeTestPass;
  if (!validNodeTestIdentity(pass)) return { status: 'blocked', code: 'INVALID_NODE_TEST_PASS' };
  if (pass.file !== expected.file || pass.name !== expected.name) {
    return { status: 'blocked', code: 'NODE_TEST_PASS_MISMATCH' };
  }
}

// The trusted local host supplies the current workflow item and its saved result
// command receipt, the approved plan, and an independently measured snapshot.
// The submission holds normalized observations from that host. All inputs are JSON
// records. A successful match returns a receipt for review without writing state.
export function verifyLocalEvidencePilot({ item, resultReceipt, approvedPlan, currentSnapshot, submission, now }) {
  const run = item?.runs?.at(-1);
  const plan = approvedPlan;
  const binding = plan?.binding;
  if (!run || !binding || binding.workId !== item.taskId || binding.runId !== run.id ||
      !Number.isSafeInteger(binding.fence) || binding.fence < 1 || binding.fence !== run.fence ||
      binding.actorId !== run.actor?.id || run.reconciledAt) return blocked('PILOT_RUN_MISMATCH');

  if (item.executionApproved !== true || item.environment !== 'local-future' ||
      plan.environment !== item.environment || run.environment !== item.environment ||
      plan.scope !== item.scope || run.scope !== item.scope ||
      typeof item.approvalRef !== 'string' || item.approvalRef.trim() === '' ||
      binding.approvalRef !== item.approvalRef || run.approvalRef !== item.approvalRef) {
    return blocked('PILOT_APPROVAL_MISMATCH');
  }

  const startedAt = Date.parse(run.startedAt);
  const leaseUntil = Date.parse(run.leaseUntil);
  if (!Number.isFinite(startedAt) || !Number.isFinite(leaseUntil) ||
      plan.notBefore < startedAt || plan.expiresAt > leaseUntil || now >= leaseUntil) {
    return blocked('PILOT_LEASE_MISMATCH');
  }

  const resultAt = Date.parse(run.result?.at);
  if (item.state !== 'verification' || run.review || run.result?.outcome !== 'success' ||
      !Number.isFinite(resultAt) || resultAt < plan.notBefore || resultAt > now ||
      resultReceipt?.operation !== 'result' || resultReceipt.taskId !== item.taskId ||
      resultReceipt.runId !== run.id || resultReceipt.fence !== run.fence ||
      resultReceipt.actorId !== binding.actorId || resultReceipt.at !== run.result.at) {
    return blocked('PILOT_RESULT_MISMATCH');
  }

  const planDigest = digest(plan);
  if (submission?.planDigest !== planDigest) return blocked('PILOT_APPROVAL_MISMATCH');
  const resultDigest = digest(run.result);
  const resultReceiptDigest = digest(resultReceipt);
  if (submission.resultDigest !== resultDigest || submission.resultReceiptDigest !== resultReceiptDigest) {
    return blocked('PILOT_RESULT_MISMATCH');
  }
  if (!currentSnapshot?.binding || digest(currentSnapshot.binding) !== digest(binding) ||
      currentSnapshot.treeHash !== plan.afterTreeHash || currentSnapshot.patchDigest !== plan.reviewedPatchDigest) {
    return blocked('PILOT_SNAPSHOT_MISMATCH');
  }

  const { receipts } = submission;
  const result = classifyDelegatedExecutionEvidence(plan, receipts, now);
  if (result.status !== 'verified-for-review') return result;
  if (Object.hasOwn(plan, 'testCriterion') || Object.hasOwn(plan, 'expectedNodeTest')) {
    if (plan.testCriterion !== nodeTestCriterion || !validNodeTestIdentity(plan.expectedNodeTest)) {
      return blocked('INVALID_PLAN');
    }
    const testReceipt = receipts.find(receipt => receipt.kind === 'exec' && receipt.phase === 'test');
    const testResult = classifyNodeTest(testReceipt, plan.expectedNodeTest);
    if (testResult) return testResult;
  }
  if (receipts.some(receipt => receipt.binding.fence !== binding.fence ||
      receipt.binding.approvalRef !== binding.approvalRef)) return blocked('BINDING_MISMATCH');
  if (receipts.find(receipt => receipt.kind === 'exec' && receipt.phase === 'test').finishedAt > resultAt) {
    return blocked('PILOT_RESULT_MISMATCH');
  }
  const receiptsDigest = digest(receipts);
  if (submission.receiptsDigest !== receiptsDigest) return blocked('PILOT_RECEIPTS_MISMATCH');
  return { ...result, planDigest, resultDigest, resultReceiptDigest, receiptsDigest };
}

// Host-only port. resolveCurrent reads the owner's grant and current observation
// from protected in-process state synchronously. It must not perform I/O.
export function createCanonicalEvidencePilot({ dataPath, resolveCurrent, clock = Date.now }) {
  if (typeof resolveCurrent !== 'function') fail('PILOT_AUTHORITY_REQUIRED', 403);
  async function record(binding, operation, submission) {
    const { taskId, runId, fence } = binding;
    const evidence = structuredClone(submission);
    const result = await transaction(dataPath, data => {
      const task = data.tasks.find(row => row.id === taskId);
      const item = data.workflow?.items.find(row => row.taskId === taskId);
      const run = item?.runs.at(-1);
      if (!task || !run || run.id !== runId || run.fence !== fence || run.reconciledAt || run.review ||
          !['claimed', 'running', 'waiting', 'verification'].includes(item.state)) fail('PILOT_RUN_MISMATCH', 409);
      const { approvedPlan, approvedHead, currentSnapshot } =
        resolveCurrent(Object.freeze({ taskId, runId, fence })) ?? {};
      const grant = approvedPlan?.binding;
      if (!grant || grant.workId !== taskId || grant.runId !== runId || grant.fence !== fence ||
          grant.actorId !== run.actor.id || !item.executionApproved || item.environment !== 'local-future' ||
          approvedPlan.environment !== item.environment || run.environment !== item.environment ||
          approvedPlan.scope !== item.scope || run.scope !== item.scope || !item.approvalRef ||
          grant.approvalRef !== item.approvalRef || run.approvalRef !== item.approvalRef ||
          approvedPlan.testCriterion !== nodeTestCriterion || !validNodeTestIdentity(approvedPlan.expectedNodeTest) ||
          typeof approvedHead !== 'string' || !/^[a-f0-9]{40}$/u.test(approvedHead)) fail('PILOT_APPROVAL_MISMATCH', 403);
      const now = clock();
      const leaseUntil = Date.parse(run.leaseUntil);
      if (!Number.isSafeInteger(now) || !Number.isFinite(leaseUntil) || now >= leaseUntil ||
          !Number.isSafeInteger(approvedPlan.notBefore) || !Number.isSafeInteger(approvedPlan.expiresAt) ||
          approvedPlan.notBefore < Date.parse(run.startedAt) || approvedPlan.notBefore >= approvedPlan.expiresAt ||
          approvedPlan.expiresAt > leaseUntil || now >= approvedPlan.expiresAt) fail('PILOT_LEASE_MISMATCH', 409);

      const approvalDigest = digest([approvedPlan, approvedHead, run.leaseUntil]);
      const marker = run.canonicalEvidence;
      if (marker && (marker.approvalDigest !== approvalDigest ||
          !Number.isSafeInteger(marker.acceptUntil) || marker.acceptUntil !== Math.min(approvedPlan.expiresAt, leaseUntil))) {
        fail('PILOT_APPROVAL_CONFLICT', 409);
      }
      const executionBefore = structuredClone(item);
      let receipt = null;
      if (operation === 'local-evidence.opt-in') {
        if (marker) return { replay: true, receipt };
        run.canonicalEvidence = { approvalDigest, acceptUntil: Math.min(approvedPlan.expiresAt, leaseUntil) };
        if (run.result?.outcome === 'success' || (!run.result && (item.waiting == null || item.waiting.kind === 'verification'))) {
          item.waiting = { kind: 'verification', reason: pilotWaitingReason };
        }
      } else {
        if (!marker) fail('PILOT_OPT_IN_REQUIRED', 403);
        if (currentSnapshot?.head !== approvedHead || evidence?.head !== approvedHead) fail('PILOT_HEAD_MISMATCH', 409);
        const resultReceipt = data.workflow.commands.find(row => row.operation === 'result' &&
          row.taskId === taskId && row.runId === runId && row.fence === fence &&
          row.actorId === run.actor.id && row.at === run.result?.at);
        const verified = verifyLocalEvidencePilot({ item, resultReceipt, approvedPlan, currentSnapshot, submission: evidence, now });
        if (verified.status !== 'verified-for-review') fail(verified.code, 409);
        receipt = { ...verified, snapshotDigest: digest(currentSnapshot) };
        if (marker.receipt) {
          if (digest(marker.receipt) !== digest(receipt)) fail('PILOT_RECEIPT_CONFLICT', 409);
          return { replay: true, receipt: marker.receipt };
        }
        marker.receipt = receipt;
        item.waiting = { kind: 'verification', reason: pilotVerifiedReason };
      }
      const at = new Date(now).toISOString();
      item.updatedAt = at;
      return { receipt, at, before: task, after: task, executionBefore, executionAfter: item,
        reason: operation === 'local-evidence.opt-in' ? '現行試行の証跡照合を有効化' : '本人確認用の証跡を照合',
        eventName: 'hub.execution.changed', taskId, actorId: localHuman.id, operation };
    });
    return { receipt: result.receipt, replay: result.replay };
  }
  return Object.freeze({
    optIn: binding => record(binding, 'local-evidence.opt-in'),
    submit: (binding, submission) => record(binding, 'local-evidence.submit', submission),
  });
}
