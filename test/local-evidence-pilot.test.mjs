import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyDelegatedExecutionEvidence } from '../apps/local-hub/domain/delegated-execution-evidence.mjs';
import { applyCommand, digest, localHuman } from '../apps/local-hub/domain/workflow.mjs';
import { createCanonicalEvidencePilot, verifyLocalEvidencePilot } from '../apps/local-hub/storage/local-evidence-pilot.mjs';
import { execute, loadData, writeData } from '../apps/local-hub/storage/store.mjs';
import { seed } from './fixture.mjs';
import { createDispatcher, protocolVersion } from '../apps/local-hub/mcp/server.mjs';

const file = fileURLToPath(import.meta.url);
const name = '承認済みの架空テスト';
const fixtureMode = process.env.HUB_LOCAL_EVIDENCE_TEST_FIXTURE;
const expectedPilotWaitingReason = String.fromCodePoint(0x5b9f, 0x884c, 0x8a3c, 0x8de1, 0x306e, 0x7167, 0x5408, 0x5f85, 0x3061);

// Observe the actual test events from this file in a separate Node process.
const reporter = `export default async function *(events) {
  for await (const { type, data } of events) {
    if (type === 'test:summary' && !data.file) {
      yield JSON.stringify({ summary: { success: data.success, counts: data.counts } }) + '\\n';
    }
    if (type === 'test:pass' && data.details.type === 'test' && !data.skip && !data.todo) {
      yield JSON.stringify({ pass: { file: data.file, name: data.name } }) + '\\n';
    }
  }
}`;

function observe(mode) {
  const argv = [process.execPath, '--test', `--test-reporter=data:text/javascript,${encodeURIComponent(reporter)}`, file];
  const env = { ...process.env, HUB_LOCAL_EVIDENCE_TEST_FIXTURE: mode };
  delete env.NODE_TEST_CONTEXT; // The observer starts its own test runner and reporter.
  const child = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', env });
  assert.ifError(child.error);
  assert.equal(child.status, mode === 'fail' ? 1 : 0, child.stderr);
  assert.ok(child.stdout.trim(), child.stderr);
  const events = child.stdout.trim().split(/\r?\n/u).map(line => JSON.parse(line));
  const summaries = events.filter(event => event.summary);
  assert.equal(summaries.length, 1);
  const pass = events.find(event => event.pass?.file === file && event.pass.name === name)?.pass;
  return { argv, exitCode: child.status, nodeTestSummary: summaries[0].summary, ...(pass && { nodeTestPass: pass }) };
}

function evidenceFixture(observed) {
  const data = structuredClone(seed);
  const taskId = 'demo-unknown';
  const actor = { id: 'fixture-agent', kind: 'agent', taskIds: [taskId] };
  const environment = 'local-future';
  const scope = '架空フィクスチャの検証';
  const approvalRef = 'fixture-local-approval';
  const start = Date.now() - 1000;
  const command = (operation, fields, principal, offset) => {
    const { receipt } = applyCommand(data, {
      operation, taskId, commandId: `fixture-${operation}`, revision: data.revision,
      reason: '架空試行の回帰検証', ...fields,
    }, principal, new Date(start + offset));
    data.revision = receipt.revision;
    return receipt;
  };
  command('register', { environment, scope, approvalRef, executionApproved: true, authorizedKinds: ['agent'] }, localHuman, 0);
  const { runId, fence } = command('claim', {}, actor, 1);
  const resultReceipt = command('result', {
    runId, fence, outcome: 'success', summary: '架空の成功申告', evidenceUrls: [], nextAction: '結果を確認する',
  }, actor, 40);
  const item = data.workflow.items[0];
  const binding = { repoId: 'fixture-repo', workId: taskId, runId, fence, approvalRef, ref: 'fixture-ref',
    runnerId: 'fixture-runner', workspaceId: 'fixture-workspace', actorId: actor.id };
  const approvedPlan = {
    binding, environment, scope, notBefore: start + 2, expiresAt: start + 100000,
    beforeTreeHash: 'a'.repeat(64), afterTreeHash: 'b'.repeat(64), reviewedPatchDigest: 'c'.repeat(64),
    checks: { test: observed.argv }, testCriterion: 'node-test-summary-v1', expectedNodeTest: { file, name },
  };
  const currentSnapshot = { binding, treeHash: approvedPlan.afterTreeHash, patchDigest: approvedPlan.reviewedPatchDigest };
  const receipts = [
    { kind: 'tree', phase: 'before', receiptId: 'before', binding, at: start + 10, treeHash: approvedPlan.beforeTreeHash },
    { kind: 'tree', phase: 'after', receiptId: 'after', at: start + 20, ...currentSnapshot },
    { kind: 'exec', phase: 'test', receiptId: 'test', binding, startedAt: start + 21, finishedAt: start + 30,
      outcome: 'exited', startTreeHash: currentSnapshot.treeHash, endTreeHash: currentSnapshot.treeHash, ...observed },
  ];
  const submission = { planDigest: digest(approvedPlan), resultDigest: digest(item.runs[0].result),
    resultReceiptDigest: digest(resultReceipt), receiptsDigest: digest(receipts), receipts };
  return { data, input: { item, resultReceipt, approvedPlan, currentSnapshot, submission, now: start + 50 } };
}

if (fixtureMode) {
  test(name, { skip: fixtureMode === 'skip' }, () => assert.equal(6 * 7, fixtureMode === 'fail' ? 0 : 42));
  test('別の架空テスト', () => assert.equal(2 + 2, 4));
} else {
  test('正規台帳の現行試行に照合レシートを保存し、本人確認を待つ', async () => {
    const { data, input } = evidenceFixture({
      argv: ['node', '--test', file], exitCode: 0, nodeTestPass: { file, name },
      nodeTestSummary: { success: true, counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 } },
    });
    const root = await mkdtemp(join(tmpdir(), 'hub-canonical-evidence-'));
    try {
      const dataPath = join(root, 'tasks.json');
      const { taskId, runId, fence } = input.resultReceipt;
      const itemBeforeResult = data.workflow.items[0];
      itemBeforeResult.runs[0].result = null;
      itemBeforeResult.state = 'claimed';
      itemBeforeResult.waiting = null;
      data.workflow.commands.pop();
      data.revision -= 1;
      await writeData(dataPath, data);
      const binding = { taskId, runId, fence };
      const approvedHead = 'd'.repeat(40);
      let submission = { ...input.submission, head: approvedHead };
      const snapshot = { ...input.currentSnapshot, head: approvedHead };
      let current = { approvedPlan: input.approvedPlan, approvedHead, currentSnapshot: snapshot };
      let now = input.now;
      for (const waiting of [
        { kind: 'connection', reason: 'fixture connection wait' },
        { kind: 'approval', reason: 'fixture approval wait' },
        { kind: 'other', reason: 'fixture other wait' },
      ]) {
        const waitingData = structuredClone(data);
        waitingData.workflow.items[0].state = 'waiting';
        waitingData.workflow.items[0].waiting = waiting;
        const waitingPath = join(root, `${waiting.kind}.json`);
        await writeData(waitingPath, waitingData);
        const waitingPilot = createCanonicalEvidencePilot({ dataPath: waitingPath, clock: () => now, resolveCurrent: () => current });
        await waitingPilot.optIn(binding);
        assert.deepEqual((await loadData(waitingPath)).workflow.items[0].waiting, waiting);
      }
      const createPort = () => createCanonicalEvidencePilot({
        dataPath, clock: () => now,
        resolveCurrent: key => key.taskId === taskId && key.runId === runId && key.fence === fence ? current : undefined,
      });
      const pilot = createPort();
      const unchanged = async (operation, code) => {
        const before = await readFile(dataPath, 'utf8');
        await assert.rejects(operation, code);
        assert.equal(await readFile(dataPath, 'utf8'), before);
      };
      assert.throws(() => createCanonicalEvidencePilot({ dataPath, resolveCurrent: true }), /PILOT_AUTHORITY_REQUIRED/u);
      await unchanged(() => pilot.submit(binding, submission), /PILOT_OPT_IN_REQUIRED/u);
      await unchanged(() => pilot.optIn({ ...binding, fence: fence + 1 }), /PILOT_RUN_MISMATCH/u);
      current = true;
      await unchanged(() => pilot.optIn(binding), /PILOT_APPROVAL_MISMATCH/u);
      current = { approvedPlan: input.approvedPlan, approvedHead, currentSnapshot: snapshot };
      assert.equal((await pilot.optIn(binding)).replay, false);
      assert.equal((await createPort().optIn(binding)).replay, true);
      assert.equal((await loadData(dataPath)).workflow.items[0].waiting.reason, expectedPilotWaitingReason);
      const dispatch = createDispatcher({ dataPath });
      const response = await dispatch({ jsonrpc: '2.0', id: 'fixture-result', method: 'tools/call', params: {
        _meta: { 'io.modelcontextprotocol/protocolVersion': protocolVersion, 'io.modelcontextprotocol/clientCapabilities': {} },
        name: 'hub_execution_result', arguments: { taskId, runId, fence, revision: (await loadData(dataPath)).revision,
          commandId: 'fixture-mcp-result', reason: '架空の結果申告', outcome: 'success', summary: '架空の成功申告',
          evidenceUrls: [], nextAction: '結果を確認する' },
      } }, { id: 'fixture-agent', kind: 'agent', taskIds: [taskId] });
      assert.equal(response.error, undefined);
      const reopened = await loadData(dataPath);
      assert.equal(reopened.workflow.items[0].waiting.reason, expectedPilotWaitingReason);
      const resultReceipt = response.result.structuredContent.receipt;
      submission = { ...submission, resultDigest: digest(reopened.workflow.items[0].runs[0].result),
        resultReceiptDigest: digest(resultReceipt) };
      now = Date.now();
      const accept = async () => execute(dataPath, {
        operation: 'accept', commandId: 'fixture-accept', taskId, revision: (await loadData(dataPath)).revision,
        proof: '架空の本人確認', reason: '架空の照合結果を確認',
      }, localHuman, { now });
      await unchanged(accept, /現行試行の証跡照合が必要/u);
      await unchanged(() => pilot.submit(binding, { ...submission, head: 'e'.repeat(40) }), /PILOT_HEAD_MISMATCH/u);
      current.currentSnapshot = { ...snapshot, head: 'e'.repeat(40) };
      await unchanged(() => pilot.submit(binding, submission), /PILOT_HEAD_MISMATCH/u);
      current.currentSnapshot = { ...snapshot, treeHash: 'e'.repeat(64) };
      await unchanged(() => pilot.submit(binding, submission), /PILOT_SNAPSHOT_MISMATCH/u);
      current.currentSnapshot = snapshot;
      const first = await pilot.submit(binding, submission);
      assert.equal(first.replay, false);
      assert.equal(first.receipt.status, 'verified-for-review');
      const saved = await loadData(dataPath);
      const item = saved.workflow.items[0];
      assert.equal(item.state, 'verification');
      assert.equal(item.waiting.reason, '本人確認待ち');
      assert.equal(item.runs[0].review, undefined);
      assert.deepEqual(item.runs[0].canonicalEvidence.receipt, first.receipt);
      const beforeReplay = await readFile(dataPath, 'utf8');
      assert.deepEqual(await createPort().submit(binding, submission), { ...first, replay: true });
      assert.equal(await readFile(dataPath, 'utf8'), beforeReplay);
      const receipts = submission.receipts.map(row => row.phase === 'test' ? { ...row, receiptId: 'other-test' } : row);
      await unchanged(() => pilot.submit(binding, { ...submission, receipts, receiptsDigest: digest(receipts) }),
        /PILOT_RECEIPT_CONFLICT/u);
      now = input.approvedPlan.expiresAt;
      await unchanged(accept, { status: 409, message: '現行試行の証跡照合が必要です' });
      await unchanged(() => pilot.submit(binding, submission), /PILOT_LEASE_MISMATCH/u);
      now -= 1;
      assert.equal((await loadData(dataPath)).workflow.items[0].state, 'verification');
      assert.equal((await accept()).data.workflow.items[0].state,'accepted');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('別のテストが合格しても、承認済みのテストがスキップなら証跡は照合できない', () => {
    const observed = observe('skip');
    assert.equal(observed.nodeTestSummary.success, true);
    assert.equal(observed.nodeTestSummary.counts.passed, 1);
    assert.equal(observed.nodeTestSummary.counts.skipped, 1);
    assert.equal(observed.nodeTestPass, undefined);
    const { data, input } = evidenceFixture(observed);
    const before = structuredClone(data);
    const { testCriterion, expectedNodeTest, ...exitOnlyPlan } = input.approvedPlan;
    assert.equal(classifyDelegatedExecutionEvidence(exitOnlyPlan, input.submission.receipts, input.now).status,
      'verified-for-review');
    assert.deepEqual(verifyLocalEvidencePilot(input), { status: 'missing', code: 'NODE_TEST_PASS_MISSING' });
    assert.deepEqual(data, before);
  });

  test('失敗終了や別の名前またはファイルの合格を指定テストの成功として採用しない', () => {
    const failed = observe('fail');
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.nodeTestSummary.success, false);
    assert.equal(failed.nodeTestPass, undefined);
    assert.deepEqual(verifyLocalEvidencePilot(evidenceFixture(failed).input),
      { status: 'failed', code: 'TEST_EXIT_NONZERO' });

    const { input } = evidenceFixture(observe('pass'));
    const { receipts } = input.submission;
    for (const field of ['file', 'name']) {
      const changed = structuredClone(receipts);
      const pass = changed.find(receipt => receipt.phase === 'test').nodeTestPass;
      pass[field] = field === 'file' ? `${file}.other` : `${name} 別`;
      assert.deepEqual(verifyLocalEvidencePilot({
        ...input, submission: { ...input.submission, receipts: changed, receiptsDigest: digest(changed) },
      }), { status: 'blocked', code: 'NODE_TEST_PASS_MISMATCH' });
    }
  });

  test('現行試行と一致するダイジェストを返し、本人確認は記録しない', () => {
    const { data, input } = evidenceFixture(observe('pass'));
    const before = structuredClone(data);
    const { submission } = input;
    assert.deepEqual(verifyLocalEvidencePilot(input), {
      status: 'verified-for-review', code: 'EVIDENCE_VERIFIED', planDigest: submission.planDigest,
      resultDigest: submission.resultDigest, resultReceiptDigest: submission.resultReceiptDigest,
      receiptsDigest: submission.receiptsDigest,
    });

    for (const [field, value] of [
      ['runId', 'fixture-old-run'], ['fence', 2], ['approvalRef', 'fixture-old-approval'],
    ]) {
      const receipts = submission.receipts.map(receipt => ({ ...receipt, binding: { ...receipt.binding, [field]: value } }));
      assert.deepEqual(verifyLocalEvidencePilot({
        ...input, submission: { ...submission, receipts, receiptsDigest: digest(receipts) },
      }), { status: 'blocked', code: 'BINDING_MISMATCH' });
    }
    assert.deepEqual(verifyLocalEvidencePilot({
      ...input, item: { ...input.item, approvalRef: 'fixture-new-approval' },
    }), { status: 'blocked', code: 'PILOT_APPROVAL_MISMATCH' });
    const [run] = input.item.runs;
    for (const [changed, code] of [
      [{ submission: { ...submission, planDigest: '0'.repeat(64) } }, 'PILOT_APPROVAL_MISMATCH'],
      [{ item: { ...input.item, runs: [{ ...run, result: { ...run.result, summary: '別の成功申告' } }] } },
        'PILOT_RESULT_MISMATCH'],
      [{ resultReceipt: { ...input.resultReceipt, commandId: 'fixture-other-result' } }, 'PILOT_RESULT_MISMATCH'],
      [{ submission: { ...submission, receipts: submission.receipts.toReversed() } }, 'PILOT_RECEIPTS_MISMATCH'],
      [{ currentSnapshot: { ...input.currentSnapshot, treeHash: '0'.repeat(64) } }, 'PILOT_SNAPSHOT_MISMATCH'],
    ]) {
      assert.deepEqual(verifyLocalEvidencePilot({ ...input, ...changed }), { status: 'blocked', code });
    }
    assert.deepEqual(verifyLocalEvidencePilot({ ...input, now: input.approvedPlan.expiresAt }),
      { status: 'blocked', code: 'PLAN_EXPIRED' });
    assert.equal(input.item.state, 'verification');
    assert.equal(input.item.runs[0].review, undefined);
    assert.deepEqual(data, before);
  });
}
