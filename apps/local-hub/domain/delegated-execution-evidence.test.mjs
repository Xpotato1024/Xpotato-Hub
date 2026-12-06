import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { classifyDelegatedExecutionEvidence } from './delegated-execution-evidence.mjs';

const binding = {
  repoId: 'fixture-repo',
  workId: 'fixture-work',
  runId: 'fixture-attempt',
  ref: 'fixture-ref',
  runnerId: 'fixture-runner',
  workspaceId: 'fixture-workspace',
  actorId: 'fixture-actor',
};
const plan = {
  binding,
  notBefore: 100,
  expiresAt: 200,
  beforeTreeHash: 'a'.repeat(64),
  afterTreeHash: 'b'.repeat(64),
  reviewedPatchDigest: 'c'.repeat(64),
  checks: {
    baseline: ['node', '--test', 'baseline.test.mjs'],
    test: ['node', '--test', 'subject.test.mjs', '--fixture=private value'],
  },
};
const before = { kind: 'tree', phase: 'before', receiptId: 'before', binding, at: 110, treeHash: plan.beforeTreeHash };
const after = {
  kind: 'tree', phase: 'after', receiptId: 'after', binding, at: 140,
  treeHash: plan.afterTreeHash, patchDigest: plan.reviewedPatchDigest,
};
const baseline = {
  kind: 'exec', phase: 'baseline', receiptId: 'baseline', binding, argv: plan.checks.baseline,
  startedAt: 120, finishedAt: 130, outcome: 'exited', exitCode: 0,
  startTreeHash: plan.beforeTreeHash, endTreeHash: plan.beforeTreeHash,
};
const checked = {
  kind: 'exec', phase: 'test', receiptId: 'test', binding, argv: plan.checks.test,
  startedAt: 150, finishedAt: 160, outcome: 'exited', exitCode: 0,
  startTreeHash: plan.afterTreeHash, endTreeHash: plan.afterTreeHash,
};
const receipts = [before, baseline, after, checked];
const expectResult = (observed, status, code, approved = plan, now = 170) => {
  assert.deepEqual(classifyDelegatedExecutionEvidence(approved, observed, now), { status, code });
};

test('verifies the bound snapshots and required inner executions regardless of delivery order', () => {
  expectResult([checked, after, baseline, before], 'verified-for-review', 'EVIDENCE_VERIFIED');
});

test('the approved post-edit test is required and the baseline is optional', () => {
  expectResult([before, after, checked], 'verified-for-review', 'EVIDENCE_VERIFIED',
    { ...plan, checks: { test: plan.checks.test } });
  expectResult([before, baseline, after], 'blocked', 'NO_REQUIRED_CHECK',
    { ...plan, checks: { baseline: plan.checks.baseline } });
});

test('a pass cannot be inferred from absent requirements or an unrequested execution', () => {
  expectResult(receipts, 'blocked', 'NO_REQUIRED_CHECK', { ...plan, checks: {} });
  expectResult(receipts, 'blocked', 'UNREQUESTED_EXECUTION',
    { ...plan, checks: { test: plan.checks.test } });
  expectResult([before, baseline, after], 'missing', 'TEST_RECEIPT_MISSING');
});

test('a claim and a successful Codex wrapper exit do not count as execution evidence', () => {
  expectResult(undefined, 'missing', 'BEFORE_TREE_MISSING');
  expectResult([before, after], 'missing', 'BASELINE_RECEIPT_MISSING');
  expectResult([before, baseline, after, { kind: 'agent-message', text: 'all green' }],
    'blocked', 'INVALID_RECEIPT');
  expectResult([before, baseline, after, { kind: 'wrapper-exit', exitCode: 0 }],
    'blocked', 'INVALID_RECEIPT');
  expectResult([before, baseline, after, { ...checked, outcome: undefined }],
    'blocked', 'INVALID_RECEIPT');
});

test('sandbox provisioning failure blocks even when the outer CLI exited zero', () => {
  const error = { kind: 'sandbox-error', binding, receiptId: 'sandbox', at: 115, wrapperExitCode: 0 };
  expectResult([error], 'blocked', 'SANDBOX_PROVISIONING_FAILED');
  expectResult([...receipts, error], 'blocked', 'SANDBOX_PROVISIONING_FAILED');
});

test('runner, actor, workspace, repo, work, run and ref must all match', () => {
  for (const key of Object.keys(binding)) {
    expectResult([before, baseline, after, { ...checked, binding: { ...binding, [key]: 'other' } }],
      'blocked', 'BINDING_MISMATCH');
  }
});

test('snapshot evidence, reviewed patch digest and both execution tree hashes must match', () => {
  expectResult([before, baseline, checked], 'missing', 'AFTER_TREE_MISSING');
  expectResult([{ ...before, treeHash: plan.afterTreeHash }, baseline, after, checked],
    'blocked', 'TREE_MISMATCH');
  expectResult([before, baseline, { ...after, treeHash: plan.beforeTreeHash }, checked],
    'blocked', 'TREE_MISMATCH');
  expectResult([before, baseline, { ...after, patchDigest: 'd'.repeat(64) }, checked],
    'blocked', 'PATCH_MISMATCH');
  for (const field of ['startTreeHash', 'endTreeHash']) {
    expectResult([before, baseline, after, { ...checked, [field]: plan.beforeTreeHash }],
      'blocked', 'EXECUTION_TREE_MISMATCH');
  }
});

test('argv is compared token by token, including order, spaces, quoting and executable', () => {
  for (const argv of [
    [checked.argv.join(' ')],
    ['node.exe', ...checked.argv.slice(1)],
    [checked.argv[0], checked.argv[2], checked.argv[1], checked.argv[3]],
    [...checked.argv.slice(0, -1), '--fixture=private', 'value'],
    [...checked.argv.slice(0, -1), '"--fixture=private value"'],
  ]) {
    expectResult([before, baseline, after, { ...checked, argv }], 'blocked', 'ARGV_MISMATCH');
  }
});

test('rejects replay, contradictory outcomes and two candidate successes', () => {
  expectResult([...receipts, checked], 'blocked', 'AMBIGUOUS_RECEIPTS');
  expectResult([...receipts, { ...checked, receiptId: 'second', exitCode: 1 }], 'blocked', 'AMBIGUOUS_RECEIPTS');
  expectResult([...receipts, { ...checked, receiptId: 'second' }], 'blocked', 'AMBIGUOUS_RECEIPTS');
  expectResult([before, baseline, after, { ...checked, receiptId: after.receiptId }],
    'blocked', 'AMBIGUOUS_RECEIPTS');
});

test('rejects stale, future, expired and out-of-order evidence', () => {
  expectResult(receipts, 'blocked', 'PLAN_NOT_ACTIVE', plan, 99);
  expectResult([{ ...before, at: 99 }, baseline, after, checked], 'blocked', 'EVIDENCE_OUTSIDE_WINDOW');
  expectResult(receipts, 'blocked', 'EVIDENCE_OUTSIDE_WINDOW', plan, 159);
  expectResult(receipts, 'blocked', 'PLAN_EXPIRED', plan, 200);
  expectResult([before, baseline, after, { ...checked, startedAt: 139 }], 'blocked', 'EVIDENCE_OUT_OF_ORDER');
  expectResult([before, { ...baseline, finishedAt: 140 }, after, checked], 'blocked', 'EVIDENCE_OUT_OF_ORDER');
});

test('matches the approved baseline exit and still requires a successful post-edit test', () => {
  const expectedRed = { ...plan, baselineExit: 1 };
  const redBaseline = { ...baseline, exitCode: 1 };
  expectResult([before, redBaseline, after, checked], 'verified-for-review', 'EVIDENCE_VERIFIED', expectedRed);
  expectResult([before, redBaseline, after], 'missing', 'TEST_RECEIPT_MISSING', expectedRed);
  expectResult([before, redBaseline, after, { ...checked, exitCode: 1 }],
    'failed', 'TEST_EXIT_NONZERO', expectedRed);
  expectResult(receipts, 'failed', 'BASELINE_EXIT_MISMATCH', expectedRed);
  expectResult([before, redBaseline, after, checked], 'failed', 'BASELINE_EXIT_MISMATCH');
  expectResult(receipts, 'verified-for-review', 'EVIDENCE_VERIFIED', { ...plan, baselineExit: 0 });
});

test('rejects invalid baseline exit expectations', () => {
  for (const baselineExit of [-1, 2, '1', null, undefined]) {
    expectResult(receipts, 'blocked', 'INVALID_PLAN', { ...plan, baselineExit });
  }
  expectResult([before, after, checked], 'blocked', 'INVALID_PLAN',
    { ...plan, checks: { test: plan.checks.test }, baselineExit: 0 });
});

test('reports inner exits, launch errors and timeouts separately', () => {
  expectResult([before, baseline, after, { ...checked, exitCode: 2 }], 'failed', 'TEST_EXIT_NONZERO');
  expectResult([before, baseline, after, { ...checked, outcome: 'launch-error', exitCode: undefined }],
    'blocked', 'EXEC_LAUNCH_FAILED');
  expectResult([before, baseline, after, { ...checked, outcome: 'timeout', exitCode: undefined }],
    'failed', 'EXEC_TIMED_OUT');
});

test('only the plan opt-in requires a valid Node summary and matching pass on the post-edit receipt', () => {
  const summary = { success: true, counts: { tests: 2, passed: 1, failed: 0, cancelled: 0, skipped: 1, todo: 0 } };
  const expectedNodeTest = { file: resolve('subject.test.mjs'), name: 'known test' };
  const optedIn = { ...plan, testCriterion: 'node-test-summary-v1', expectedNodeTest };
  const withSummary = nodeTestSummary => [before, baseline, after, { ...checked, nodeTestSummary }];
  const withPass = nodeTestPass => [before, baseline, after, { ...checked, nodeTestSummary: summary, nodeTestPass }];
  expectResult(withPass(expectedNodeTest), 'verified-for-review', 'EVIDENCE_VERIFIED', optedIn);
  expectResult(withSummary(summary), 'missing', 'NODE_TEST_PASS_MISSING', optedIn);
  expectResult([before, { ...baseline, nodeTestSummary: summary, nodeTestPass: expectedNodeTest }, after, checked],
    'missing', 'NODE_TEST_SUMMARY_MISSING', optedIn);
  expectResult([before, { ...baseline, nodeTestPass: expectedNodeTest }, after, { ...checked, nodeTestSummary: summary }],
    'missing', 'NODE_TEST_PASS_MISSING', optedIn);
  for (const nodeTestPass of [
    { ...expectedNodeTest, name: 'other test' },
    { ...expectedNodeTest, file: resolve('other.test.mjs') }
  ]) expectResult(withPass(nodeTestPass), 'blocked', 'NODE_TEST_PASS_MISMATCH', optedIn);
  const wrapper = { ...expectedNodeTest, name: expectedNodeTest.file };
  expectResult(withPass(wrapper), 'blocked', 'INVALID_NODE_TEST_PASS', optedIn);
  expectResult(withPass(null), 'blocked', 'INVALID_NODE_TEST_PASS', optedIn);
  expectResult(withPass({ ...expectedNodeTest, skip: true }), 'blocked', 'INVALID_NODE_TEST_PASS', optedIn);
  for (const expected of [undefined, wrapper, { ...expectedNodeTest, file: 'subject.test.mjs' }]) {
    expectResult(receipts, 'blocked', 'INVALID_PLAN', { ...optedIn, expectedNodeTest: expected });
  }
  expectResult(withSummary(null), 'verified-for-review', 'EVIDENCE_VERIFIED');
  expectResult(withPass(null), 'verified-for-review', 'EVIDENCE_VERIFIED');
  expectResult(receipts, 'blocked', 'INVALID_PLAN', { ...plan, testCriterion: 'unknown' });
  for (const value of [-1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, undefined, 2]) {
    expectResult(withSummary({ ...summary, counts: { ...summary.counts, passed: value } }),
      'blocked', 'INVALID_NODE_TEST_SUMMARY', optedIn);
  }
  for (const nodeTestSummary of [null, {}, { ...summary, success: 'true' }, { ...summary, counts: [] }]) {
    expectResult(withSummary(nodeTestSummary), 'blocked', 'INVALID_NODE_TEST_SUMMARY', optedIn);
  }
  for (const field of ['failed', 'cancelled']) {
    expectResult(withSummary({ ...summary, counts: { ...summary.counts, skipped: 0, [field]: 1 } }),
      'failed', 'NODE_TEST_FAILED', optedIn);
  }
  expectResult(withSummary({ ...summary, success: false }), 'failed', 'NODE_TEST_FAILED', optedIn);
  expectResult(withSummary({ ...summary, counts: { ...summary.counts, passed: 0, skipped: 0, todo: 2 } }),
    'failed', 'NODE_TEST_NO_PASS', optedIn);
});

test('malformed inputs fail closed and results only expose the status and fixed code', () => {
  expectResult(receipts, 'blocked', 'INVALID_PLAN', { ...plan, checks: { test: [] } });
  expectResult(receipts, 'blocked', 'INVALID_PLAN', { ...plan, checks: { test: [, 'arg'] } });
  expectResult(receipts, 'blocked', 'INVALID_PLAN', { ...plan, checks: { typo: ['node'] } });
  expectResult(receipts, 'blocked', 'INVALID_PLAN', { ...plan, reviewedPatchDigest: 'private data' });
  expectResult(receipts, 'blocked', 'INVALID_PLAN', plan, NaN);
  expectResult('private agent text', 'blocked', 'INVALID_RECEIPT');
  expectResult([before, baseline, after, { ...checked, exitCode: '0' }], 'blocked', 'INVALID_RECEIPT');
  expectResult([before, baseline, after, { ...checked, startedAt: 161 }], 'blocked', 'INVALID_RECEIPT');
  expectResult([before, baseline, after, { ...checked, outcome: 'timeout' }], 'blocked', 'INVALID_RECEIPT');
});

test('a trailing line break cannot count as one of the 64 hex digits in a digest', () => {
  const patchDigest = 'c'.repeat(63) + '\n';
  expectResult([before, baseline, { ...after, patchDigest }, checked], 'blocked', 'INVALID_PLAN',
    { ...plan, reviewedPatchDigest: patchDigest });
});
