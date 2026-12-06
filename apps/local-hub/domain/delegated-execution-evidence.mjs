import { isAbsolute } from 'node:path';

const bindingFields = ['repoId', 'workId', 'runId', 'ref', 'runnerId', 'workspaceId', 'actorId'];
const phases = {
  tree: ['before', 'after'],
  exec: ['baseline', 'test'],
};
const record = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const token = value => typeof value === 'string' && value.trim() !== '';
const hash = value => typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);
const nonNegativeSafeInteger = value => Number.isSafeInteger(value) && value >= 0;
const argvArray = value => Array.isArray(value) && token(value[0]) &&
  [...value].every(arg => typeof arg === 'string' && !arg.includes('\0'));
const bindingShape = value => record(value) && bindingFields.every(field => token(value[field]));

const blocked = code => ({ status: 'blocked', code });
const missing = code => ({ status: 'missing', code });
const failed = code => ({ status: 'failed', code });

function validNodeTestIdentity(value) {
  return record(value) && Object.keys(value).length === 2 && Object.hasOwn(value, 'file') && Object.hasOwn(value, 'name') &&
    token(value.file) && isAbsolute(value.file) && !value.file.includes('\0') &&
    token(value.name) && !isAbsolute(value.name) && !value.name.includes('\0');
}

function validPlan(plan, now) {
  return record(plan) && bindingShape(plan.binding) && nonNegativeSafeInteger(now) &&
    nonNegativeSafeInteger(plan.notBefore) && nonNegativeSafeInteger(plan.expiresAt) && plan.notBefore < plan.expiresAt &&
    hash(plan.beforeTreeHash) && hash(plan.afterTreeHash) && hash(plan.reviewedPatchDigest) &&
    record(plan.checks) && Object.getOwnPropertyNames(plan.checks).every(phase =>
      phases.exec.includes(phase) && argvArray(plan.checks[phase])) &&
    (Object.hasOwn(plan, 'testCriterion')
      ? plan.testCriterion === 'node-test-summary-v1' && validNodeTestIdentity(plan.expectedNodeTest)
      : !Object.hasOwn(plan, 'expectedNodeTest')) &&
    (!Object.hasOwn(plan, 'baselineExit') ||
      (Object.hasOwn(plan.checks, 'baseline') && (plan.baselineExit === 0 || plan.baselineExit === 1)));
}

function validReceipt(receipt) {
  if (!record(receipt) || !token(receipt.receiptId) || !bindingShape(receipt.binding)) return false;
  switch (receipt.kind) {
    case 'sandbox-error':
      return nonNegativeSafeInteger(receipt.at);
    case 'tree':
      return phases.tree.includes(receipt.phase) && nonNegativeSafeInteger(receipt.at) &&
        hash(receipt.treeHash) && (receipt.phase === 'before' || hash(receipt.patchDigest));
    case 'exec':
      if (!phases.exec.includes(receipt.phase) || !argvArray(receipt.argv) ||
          !nonNegativeSafeInteger(receipt.startedAt) || !nonNegativeSafeInteger(receipt.finishedAt) ||
          receipt.startedAt > receipt.finishedAt) {
        return false;
      }
      if (receipt.outcome === 'exited') {
        return Number.isSafeInteger(receipt.exitCode) &&
          hash(receipt.startTreeHash) && hash(receipt.endTreeHash);
      }
      return ['launch-error', 'timeout'].includes(receipt.outcome) && receipt.exitCode === undefined;
    default:
      return false;
  }
}

function checkExecution(receipt, argv, treeHash, precedingTimestamp, expectedExit = 0) {
  if (receipt.argv.length !== argv.length || !argv.every((arg, index) => arg === receipt.argv[index])) {
    return blocked('ARGV_MISMATCH');
  }
  if (receipt.startedAt <= precedingTimestamp) return blocked('EVIDENCE_OUT_OF_ORDER');
  if (receipt.outcome === 'launch-error') return blocked('EXEC_LAUNCH_FAILED');
  if (receipt.outcome === 'timeout') return failed('EXEC_TIMED_OUT');
  if (receipt.startTreeHash !== treeHash || receipt.endTreeHash !== treeHash) {
    return blocked('EXECUTION_TREE_MISMATCH');
  }
  if (receipt.exitCode !== expectedExit) {
    return failed(receipt.phase === 'baseline' ? 'BASELINE_EXIT_MISMATCH' : 'TEST_EXIT_NONZERO');
  }
}

function checkNodeTestEvidence(test, expected) {
  if (!Object.hasOwn(test, 'nodeTestSummary')) return missing('NODE_TEST_SUMMARY_MISSING');
  const summary = test.nodeTestSummary;
  if (!record(summary) || typeof summary.success !== 'boolean' || !record(summary.counts)) {
    return blocked('INVALID_NODE_TEST_SUMMARY');
  }
  const { tests, passed, failed: failures, cancelled, skipped, todo } = summary.counts;
  if (![tests, passed, failures, cancelled, skipped, todo].every(nonNegativeSafeInteger) ||
      tests !== passed + failures + cancelled + skipped + todo) {
    return blocked('INVALID_NODE_TEST_SUMMARY');
  }
  if (!summary.success || failures !== 0 || cancelled !== 0) return failed('NODE_TEST_FAILED');
  if (passed === 0) return failed('NODE_TEST_NO_PASS');
  if (!Object.hasOwn(test, 'nodeTestPass')) return missing('NODE_TEST_PASS_MISSING');
  const pass = test.nodeTestPass;
  if (!validNodeTestIdentity(pass)) return blocked('INVALID_NODE_TEST_PASS');
  if (pass.name !== expected.name || pass.file !== expected.file) return blocked('NODE_TEST_PASS_MISMATCH');
}

// The caller authenticates the observer, approves the plan and supplies its clock.
export function classifyDelegatedExecutionEvidence(plan, receipts = [], now) {
  if (!validPlan(plan, now)) return blocked('INVALID_PLAN');
  if (now < plan.notBefore) return blocked('PLAN_NOT_ACTIVE');
  if (now >= plan.expiresAt) return blocked('PLAN_EXPIRED');
  if (!Object.hasOwn(plan.checks, 'test')) return blocked('NO_REQUIRED_CHECK');
  if (!Array.isArray(receipts)) return blocked('INVALID_RECEIPT');

  const byPhase = new Map();
  const receiptIds = new Set();
  for (const receipt of receipts) {
    if (!validReceipt(receipt)) return blocked('INVALID_RECEIPT');
    if (bindingFields.some(field => receipt.binding[field] !== plan.binding[field])) {
      return blocked('BINDING_MISMATCH');
    }
    const start = receipt.kind === 'exec' ? receipt.startedAt : receipt.at;
    const end = receipt.kind === 'exec' ? receipt.finishedAt : receipt.at;
    if (start < plan.notBefore || end > now) return blocked('EVIDENCE_OUTSIDE_WINDOW');
    if (receipt.kind === 'exec' && !Object.hasOwn(plan.checks, receipt.phase)) {
      return blocked('UNREQUESTED_EXECUTION');
    }
    const phase = receipt.kind === 'sandbox-error' ? receipt.kind : receipt.phase;
    if (byPhase.has(phase) || receiptIds.has(receipt.receiptId)) return blocked('AMBIGUOUS_RECEIPTS');
    byPhase.set(phase, receipt);
    receiptIds.add(receipt.receiptId);
  }
  if (byPhase.has('sandbox-error')) return blocked('SANDBOX_PROVISIONING_FAILED');

  const before = byPhase.get('before');
  if (!before) return missing('BEFORE_TREE_MISSING');
  if (before.treeHash !== plan.beforeTreeHash) return blocked('TREE_MISMATCH');

  let precedingTimestamp = before.at;
  if (Object.hasOwn(plan.checks, 'baseline')) {
    const baseline = byPhase.get('baseline');
    if (!baseline) return missing('BASELINE_RECEIPT_MISSING');
    const expectedExit = Object.hasOwn(plan, 'baselineExit') ? plan.baselineExit : 0;
    const issue = checkExecution(baseline, plan.checks.baseline, before.treeHash, precedingTimestamp, expectedExit);
    if (issue) return issue;
    precedingTimestamp = baseline.finishedAt;
  }

  const after = byPhase.get('after');
  if (!after) return missing('AFTER_TREE_MISSING');
  if (after.at <= precedingTimestamp) return blocked('EVIDENCE_OUT_OF_ORDER');
  if (after.treeHash !== plan.afterTreeHash) return blocked('TREE_MISMATCH');
  if (after.patchDigest !== plan.reviewedPatchDigest) return blocked('PATCH_MISMATCH');

  const test = byPhase.get('test');
  if (!test) return missing('TEST_RECEIPT_MISSING');
  const issue = checkExecution(test, plan.checks.test, after.treeHash, after.at);
  if (issue) return issue;
  if (plan.testCriterion === 'node-test-summary-v1') {
    const nodeTestIssue = checkNodeTestEvidence(test, plan.expectedNodeTest);
    if (nodeTestIssue) return nodeTestIssue;
  }
  return { status: 'verified-for-review', code: 'EVIDENCE_VERIFIED' };
}
