import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { mock, run, suite, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { seed } from './fixture.mjs';

// This mode calls the actual HTTP handlers without sockets or disk artifacts.
// The default runs the same scenarios over loopback on the real file store.
const memory = process.env.HUB_PILOT_MEMORY_TEST === '1';
const files = new Map();
if (memory) {
  const fileError = code => Object.assign(new Error(code), { code });
  function read(path) {
    if (!files.has(path)) throw fileError('ENOENT');
    return files.get(path);
  }
  function create(path) {
    if (files.has(path)) throw fileError('EEXIST');
    files.set(path, '');
  }
  mock.module('node:fs/promises', { namedExports: {
    readFile: async path => read(path),
    mkdir: async () => {},
    open: async path => {
      create(path);
      return { writeFile: async bytes => files.set(path, bytes), sync: async () => {}, close: async () => {} };
    },
    writeFile: async (path, bytes) => { create(path); files.set(path, bytes); },
    rename: async (from, to) => { files.set(to, read(from)); files.delete(from); },
    unlink: async path => { read(path); files.delete(path); }
  } });
}

const { createServer } = await import('../apps/local-hub/server.mjs');
const { createDispatcher, createMCPServer, protocolVersion } = await import('../apps/local-hub/mcp/server.mjs');
const { createSession } = await import('../apps/local-hub/mcp/stdio-readonly-session.mjs');
const { loadData, writeData } = await import('../apps/local-hub/storage/store.mjs');
const { createLocalEvidencePilot } = await import('../apps/local-hub/storage/local-evidence-pilot.mjs');
const { approvedPlanDigest } = await import('../apps/local-hub/domain/workflow.mjs');

const taskId = 'demo-unknown';
const agent = { kind: 'agent', id: 'fixture-agent', taskIds: [taskId], allowedEnvironments: ['local-future'] };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const beforeSource = 'export const answer = 41;\n', afterSource = 'export const answer = 42;\n';
const beforeTreeHash = hash(beforeSource), afterTreeHash = hash(afterSource);
const reviewedPatchDigest = hash(`- ${beforeSource}+ ${afterSource}`);
const argv = [process.execPath, '--input-type=module', '--eval',
  `${afterSource}import assert from 'node:assert/strict'; assert.equal(answer, 42);`];
const knownTestName = 'known pilot test';
const otherTestName = 'other pilot test';
const observerFixtureMode = process.env.HUB_PILOT_OBSERVER_FIXTURE;
const observerInvocation = process.argv[2] === '--observe-pilot-test';
const pilotTest = (name, callback) => {
  if (!observerInvocation && !observerFixtureMode) test(name, callback);
};

if (observerFixtureMode) {
  const checkAnswer = () => assert.match(afterSource, /answer = 42/);
  if (observerFixtureMode === 'suite') {
    suite(knownTestName, () => test(otherTestName, checkAnswer));
  } else {
    const skip = observerFixtureMode === 'skip', todo = observerFixtureMode === 'todo';
    if (observerFixtureMode !== 'wrong') test(knownTestName, { skip, todo }, checkAnswer);
    if (observerFixtureMode === 'wrong' || skip || todo) test(otherTestName, checkAnswer);
  }
}

function nodeTestArgv(mode, { file, name }) {
  return [process.execPath, fileURLToPath(import.meta.url), '--observe-pilot-test', mode, file, name];
}

if (observerInvocation) {
  const [, , , mode, file, name] = process.argv;
  process.env.HUB_PILOT_OBSERVER_FIXTURE = mode;
  const events = run({ files: mode === 'zero' ? [] : [file] });
  const summaries = [];
  let nodeTestPass, sawFileWrapper = false;
  for await (const { type, data } of events) {
    if (type === 'test:summary' && data.file === undefined) summaries.push(data);
    if (type !== 'test:pass') continue;
    if (data.file === file && data.name === data.file) sawFileWrapper = true;
    if (data.details?.type === 'test' && data.skip === undefined && data.todo === undefined &&
        !isAbsolute(data.name) && data.name === name && data.file === file) {
      nodeTestPass = { name: data.name, file: data.file };
    }
  }
  if (mode === 'empty') assert.equal(sawFileWrapper, true);
  assert.equal(summaries.length, 1);
  const { success, counts } = summaries[0];
  const nodeTestSummary = mode === 'missing' ? undefined : { success, counts };
  process.stdout.write(JSON.stringify({ nodeTestSummary, nodeTestPass }));
}

async function waitForTimestamp(minimum) {
  const deadline = performance.now() + 1000;
  let now = Date.now();
  while (now < minimum && performance.now() < deadline) {
    await setTimeout(1);
    now = Date.now();
  }
  assert.ok(now >= minimum, `Fixture clock did not reach ${minimum} (last reading: ${now})`);
  return now;
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

async function endpoint(t, server) {
  if (!memory) {
    const origin = await listen(t, server);
    return { origin, send: (path, options) => fetch(`${origin}${path}`, options) };
  }
  const origin = 'http://127.0.0.1:4317';
  const [handler] = server.listeners('request');
  return { origin, async send(path, { method, headers, body = '' }) {
    const allHeaders = Object.fromEntries(new Headers({ ...headers, Host: new URL(origin).host }));
    const req = Object.assign(Readable.from([Buffer.from(body)]), {
      method, url: path, headers: allHeaders, rawHeaders: Object.entries(allHeaders).flat(),
      socket: { localPort: 4317, remoteAddress: '127.0.0.1' }
    });
    let status, output;
    await handler(req, { writeHead: code => { status = code; }, end: value => { output = value; } });
    assert.ok(status, 'HTTP handler returned without a response');
    return new Response(output, { status });
  } };
}

async function fixture(t, pilotMode = true, nodeTestMode) {
  const dir = memory ? join(tmpdir(), `memory-${randomUUID()}`) : await mkdtemp(join(tmpdir(), 'hub-evidence-pilot-'));
  const dataPath = join(dir, 'tasks.json');
  if (!memory) t.after(() => rm(dir, { recursive: true, force: true }));
  await writeData(dataPath, structuredClone(seed));
  let current;
  const openPilot = () => createLocalEvidencePilot({ dataPath, readCurrent: () => structuredClone(current) });
  const pilot = openPilot();
  const openWeb = () => endpoint(t, createServer(dataPath, { pilotAcceptance: {
    authorize: (req, id) => id === taskId && req.headers['x-test-operator'] === 'fixture-only',
    readCurrent: pilot.readCurrent
  } }));
  const web = await openWeb();
  const mcp = await endpoint(t, createMCPServer({ dataPath,
    authenticate: req => req.headers['x-test-agent'] === 'fixture-only' ? agent : null
  }));
  const webPost = (path, body, headers = {}, server = web) => server.send(path, { method: path === '/api/tasks' ? 'PUT' : 'POST',
    headers: { Origin: server.origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const command = (revision, fields) => ({ taskId, commandId: randomUUID(), revision, reason: '仮想パイロット', ...fields });
  const webCommand = (revision, operation, fields = {}, headers) => webPost('/api/execution', command(revision, { operation, ...fields }), headers);
  async function call(method, name, args, authenticated = true) {
    const headers = { 'Content-Type': 'application/json', 'MCP-Protocol-Version': protocolVersion, 'Mcp-Method': method };
    if (name) headers['Mcp-Name'] = name;
    if (authenticated) headers['x-test-agent'] = 'fixture-only';
    const response = await mcp.send('/mcp', { method: 'POST', headers, body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method, params: { name, arguments: args, _meta: {
        'io.modelcontextprotocol/protocolVersion': protocolVersion,
        'io.modelcontextprotocol/clientCapabilities': {}
      } }
    }) });
    return { status: response.status, body: await response.json() };
  }
  const response = await webCommand(1, 'register', { environment: 'local-future', authorizedKinds: ['agent'],
    scope: '合成 fixture', approvalRef: 'fixture-approval', executionApproved: true, nextAction: '仮想確認',
    ...(pilotMode ? { evidencePolicy: 'local-evidence-v1' } : {}) });
  assert.equal(response.status, 200);
  const claim = await call('tools/call', 'hub_execution_claim', command(2, {}));
  const { runId, fence } = claim.body.result.structuredContent.receipt;
  const item = async () => (await loadData(dataPath)).workflow.items[0];
  const owned = command(pilotMode ? 4 : 3, { runId, fence, outcome: 'success', summary: '成功の申告',
    evidenceUrls: ['https://example.invalid/claim-only'], nextAction: '仮想レビュー' });
  const claimResult = (changes = {}) => call('tools/call', 'hub_execution_result', { ...owned, ...changes });

  async function approve(revision = 3, changes = {}) {
    const expectedNodeTest = nodeTestMode ? {
      file: fileURLToPath(nodeTestMode === 'empty' ? new URL('./fixture.mjs', import.meta.url) : import.meta.url),
      name: knownTestName
    } : undefined;
    const checkArgv = nodeTestMode ? nodeTestArgv(nodeTestMode, expectedNodeTest) : argv;
    const approved = await pilot.approve({ revision, taskId, runId, repoId: 'fixture-repo', ref: 'refs/heads/fixture',
      runnerId: 'fixture-runner', workspaceId: 'fixture-workspace', expiresAt: Date.now() + 120000,
      beforeTreeHash, afterTreeHash, reviewedPatchDigest, checks: { test: checkArgv },
      ...(nodeTestMode ? { testCriterion: 'node-test-summary-v1', expectedNodeTest } : {}), ...changes });
    const approval = approved.data.workflow.items[0].runs.at(-1).evidenceApproval;
    const { plan, planDigest } = approval;
    const { binding, notBefore: at } = plan;
    const snapshot = { binding, treeHash: afterTreeHash, patchDigest: reviewedPatchDigest };
    current = structuredClone(snapshot);
    // A timer can resolve before the Windows wall clock advances.
    const afterAt = await waitForTimestamp(at + 1);
    const startedAt = await waitForTimestamp(afterAt + 1);
    // The fixture host invokes a single fixed check and observes the child exit.
    const execution = spawnSync(checkArgv[0], checkArgv.slice(1), { env: {}, timeout: 10000, encoding: 'utf8' });
    assert.equal(execution.error, undefined);
    assert.equal(execution.status, 0, execution.stderr);
    const finishedAt = await waitForTimestamp(startedAt);
    const receipts = [
      { kind: 'tree', phase: 'before', receiptId: 'before', binding, at, treeHash: beforeTreeHash },
      { kind: 'tree', phase: 'after', receiptId: 'after', binding, at: afterAt, treeHash: afterTreeHash, patchDigest: reviewedPatchDigest },
      { kind: 'exec', phase: 'test', receiptId: 'test', binding, argv: checkArgv, startedAt, finishedAt,
        outcome: 'exited', exitCode: execution.status, startTreeHash: hash(afterSource), endTreeHash: hash(afterSource),
        ...(nodeTestMode ? JSON.parse(execution.stdout) : {}) }
    ];
    return { approval, snapshot, evidence: { taskId, runId, planDigest, receipts } };
  }
  return { dataPath, item, call, webPost, webCommand, command, claimResult, approve, openPilot, openWeb, pilot, runId,
    setCurrent: value => { current = value; } };
}

const operator = { 'x-test-operator': 'fixture-only' };

pilotTest('Node の最終集計と承認済みのテストの合格を照合する', async t => {
  for (const [mode, expectedCode, counts] of [
    ['pass', null, { tests: 1, passed: 1, skipped: 0 }],
    ['empty', 'NODE_TEST_PASS_MISSING', { tests: 1, passed: 1 }],
    ['wrong', 'NODE_TEST_PASS_MISSING', { tests: 1, passed: 1 }],
    ['zero', 'NODE_TEST_NO_PASS', { tests: 0, passed: 0, skipped: 0 }],
    ['skip', 'NODE_TEST_PASS_MISSING', { tests: 2, passed: 1, skipped: 1 }],
    ['todo', 'NODE_TEST_PASS_MISSING', { tests: 2, passed: 1, todo: 1 }],
    ['suite', 'NODE_TEST_PASS_MISSING', { tests: 1, passed: 1, suites: 1 }],
    ['missing', 'NODE_TEST_SUMMARY_MISSING', null]
  ]) {
    await t.test(mode, async sub => {
      const f = await fixture(sub, true, mode);
      const { approval, evidence } = await f.approve();
      const { testCriterion, expectedNodeTest, ...planWithoutCriterion } = approval.plan;
      assert.equal(testCriterion, 'node-test-summary-v1');
      const legacyDigest = approvedPlanDigest({ ...approval, plan: planWithoutCriterion });
      assert.notEqual(evidence.planDigest, legacyDigest);
      for (const field of ['name', 'file']) {
        const changedIdentity = { ...expectedNodeTest, [field]: `${expectedNodeTest[field]}-changed` };
        const changedPlan = { ...approval.plan, expectedNodeTest: changedIdentity };
        assert.notEqual(evidence.planDigest, approvedPlanDigest({ ...approval, plan: changedPlan }));
      }
      const { exitCode, nodeTestSummary, nodeTestPass } = evidence.receipts.at(-1);
      assert.equal(exitCode, 0);
      assert.deepEqual(nodeTestPass, ['pass', 'missing'].includes(mode) ? expectedNodeTest : undefined);
      if (counts) {
        assert.equal(nodeTestSummary.success, true);
        for (const [key, value] of Object.entries(counts)) assert.equal(nodeTestSummary.counts[key], value);
        assert.equal(nodeTestSummary.counts.failed, 0);
      } else {
        assert.equal(nodeTestSummary, undefined);
      }

      assert.ok((await f.claimResult()).body.result);
      const pending = await loadData(f.dataPath);
      assert.equal(pending.workflow.items[0].state, 'evidence-pending');
      if (expectedCode) {
        await assert.rejects(f.pilot.submit(evidence), { message: expectedCode, status: 409 });
        assert.deepEqual(await loadData(f.dataPath), pending);
        assert.equal((await f.webCommand(pending.revision, 'accept', { proof: '集計の確認' }, operator)).status, 409);
      } else {
        await assert.rejects(f.pilot.submit({ ...evidence, planDigest: legacyDigest }), { status: 409 });
        const { data } = await f.pilot.submit(evidence);
        assert.equal((await f.item()).state, 'evidence-review'); // JSON 再読込も照合する。
        assert.equal((await f.webCommand(data.revision, 'accept', { proof: '集計の確認' })).status, 409);
        assert.equal((await f.webCommand(data.revision, 'accept', { proof: '集計の確認' }, operator)).status, 200);
        assert.equal((await f.item()).state, 'accepted');
      }
    });
  }
});

pilotTest('MCP申告は証拠待ちとなり、照合とJSON再読込の後に本人だけが受け入れる', async t => {
  const f = await fixture(t);
  const { snapshot, evidence } = await f.approve();
  const receive = createSession({ dispatch: createDispatcher({ dataPath: f.dataPath }), taskIds: [taskId] });
  const initialized = await receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', clientInfo: { name: 'pilot-test', version: '1' }, capabilities: {}
  } });
  assert.equal(initialized.result.protocolVersion, '2025-11-25');
  await receive({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const stdioState = async () => (await receive({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'hub_tasks_list', arguments: {} } })).result.structuredContent.tasks[0].executionState;
  const noAuth = await f.call('tools/call', 'hub_task_get', { taskId }, false);
  assert.equal(noAuth.status, 401);
  assert.ok((await f.call('tools/call', 'hub_task_get', { taskId: 'demo-goal' })).body.error);
  const tools = (await f.call('tools/list')).body.result.tools;
  assert.equal(tools.some(tool => /approve|verify|observe|accept/.test(tool.name)), false);
  assert.ok((await f.call('tools/call', 'hub_execution_observe', evidence)).body.error);
  assert.equal((await f.webCommand(4, 'evidence.verify', evidence, operator)).status, 400);
  assert.ok((await f.claimResult({ evidenceVerified: true })).body.error);
  assert.ok((await f.claimResult()).body.result);
  assert.equal((await f.claimResult()).body.result.structuredContent.replay, true);
  assert.ok((await f.claimResult({ summary: '矛盾する再送' })).body.error);
  assert.equal((await f.item()).state, 'evidence-pending');
  assert.equal(await stdioState(), 'evidence-pending');
  assert.equal((await f.webCommand(5, 'accept', { proof: 'URL・申告のみ' }, operator)).status, 409);
  const unchanged = await loadData(f.dataPath);

  for (const [expected, edit] of [
    ['BINDING_MISMATCH', rs => rs[2].binding = { ...rs[2].binding, actorId: 'other' }],
    ['BINDING_MISMATCH', rs => rs[2].binding = { ...rs[2].binding, ref: 'refs/heads/other' }],
    ['TREE_MISMATCH', rs => rs[1].treeHash = beforeTreeHash],
    ['PATCH_MISMATCH', rs => rs[1].patchDigest = beforeTreeHash],
    ['ARGV_MISMATCH', rs => rs[2].argv = ['fixture-node', '--version']],
    ['TEST_EXIT_NONZERO', rs => rs[2].exitCode = 1],
    ['EXEC_LAUNCH_FAILED', rs => { rs[2].outcome = 'launch-error'; delete rs[2].exitCode; }],
    ['TEST_RECEIPT_MISSING', rs => rs.pop()]
  ]) {
    const candidate = structuredClone(evidence);
    edit(candidate.receipts);
    await assert.rejects(f.pilot.submit(candidate), { message: expected, status: 409 });
  }
  for (const candidate of [{ ...evidence, runId: 'wrong-run' }, { ...evidence, taskId: 'demo-goal' },
    { ...evidence, planDigest: beforeTreeHash }]) await assert.rejects(f.pilot.submit(candidate), { status: 409 });
  f.setCurrent({ ...snapshot, patchDigest: beforeTreeHash });
  await assert.rejects(f.pilot.submit(evidence), { status: 409 });
  assert.deepEqual(await loadData(f.dataPath), unchanged);

  f.setCurrent(snapshot);
  assert.equal((await f.pilot.submit(evidence)).data.workflow.items[0].state, 'evidence-review');
  assert.equal(await stdioState(), 'evidence-review');
  const reopened = f.openPilot();
  assert.equal((await reopened.submit(evidence)).replay, true);
  await assert.rejects(reopened.submit({ ...evidence, receipts: evidence.receipts.slice(0, 2) }), { status: 409 });
  const reviewed = await loadData(f.dataPath);
  assert.equal(reviewed.revision, 6);
  assert.equal(reviewed.workflow.items[0].runs[0].review, undefined);
  assert.equal(reviewed.workflow.events.at(-1).data.operation, 'evidence.verify');
  assert.ok((await f.call('tools/call', 'hub_execution_accept', f.command(6, { proof: '自己承認' }))).body.error);
  assert.equal((await f.webCommand(6, 'accept', { proof: 'ローカルからの申告' })).status, 409);
  assert.equal((await f.webCommand(6, 'accept', { proof: '仮想確認' }, { ...operator, Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await f.webCommand(5, 'accept', { proof: '古い表示' }, operator)).status, 409);
  f.setCurrent({ ...snapshot, treeHash: beforeTreeHash });
  assert.equal((await f.webCommand(6, 'accept', { proof: 'ツリー変更' }, operator)).status, 409);
  assert.deepEqual(await loadData(f.dataPath), reviewed);

  f.setCurrent(snapshot);
  const accept = f.command(6, { operation: 'accept', proof: '承認済みパッチと観測を本人が確認' });
  assert.equal((await f.webPost('/api/execution', accept, operator)).status, 200);
  assert.equal((await (await f.webPost('/api/execution', accept, operator)).json()).replay, true);
  const final = await loadData(f.dataPath);
  assert.equal(final.revision, 7);
  assert.equal(final.tasks[0].status, '未確認');
  assert.equal(final.workflow.items[0].state, 'accepted');
  assert.equal(final.workflow.items[0].runs[0].review.actorId, 'local-owner');
});

pilotTest('承認根拠の変更と回復後の旧runは現在の台帳を進めない', async t => {
  const f = await fixture(t);
  const { evidence } = await f.approve();
  assert.ok((await f.claimResult()).body.result);
  await f.pilot.submit(evidence);
  const { tasks } = await loadData(f.dataPath);
  assert.equal((await f.webPost('/api/tasks', { revision: 6, task: { ...tasks[0], notes: '承認後に変更' }, reason: '仮想変更' })).status, 200);
  const changed = await loadData(f.dataPath);
  assert.equal((await f.webCommand(7, 'accept', { proof: '古い根拠' }, operator)).status, 409);
  await assert.rejects(f.pilot.submit(evidence), { status: 409 });
  assert.deepEqual(await loadData(f.dataPath), changed);
  assert.equal((await f.webCommand(7, 'reconcile', { proof: '旧run確認', retry: true, nextAction: '新しい試行' })).status, 200);
  assert.equal((await f.webCommand(8, 'plan', { approvalRef: 'fixture-new-approval' })).status, 200);
  const claim = await f.call('tools/call', 'hub_execution_claim', f.command(9, {}));
  assert.notEqual(claim.body.result.structuredContent.receipt.runId, f.runId);
  const retried = await loadData(f.dataPath);
  await assert.rejects(f.pilot.submit(evidence), { status: 409 });
  assert.equal((await f.webCommand(10, 'accept', { proof: '旧runの証拠' }, operator)).status, 409);
  assert.deepEqual(await loadData(f.dataPath), retried);
});

pilotTest('未指定の台帳は従来どおり本人確認を記録できる', async t => {
  const f = await fixture(t, false);
  await assert.rejects(f.approve(), { status: 409 });
  assert.ok((await f.claimResult()).body.result);
  assert.equal((await f.item()).state, 'verification');
  const leaseUntil = Date.parse((await f.item()).runs.at(-1).leaseUntil);
  t.mock.timers.enable({ apis: ['Date'], now: leaseUntil });
  assert.equal((await f.webCommand(4, 'accept', { proof: '従来の本人確認' })).status, 200);
  assert.equal((await f.item()).state, 'accepted');
});

pilotTest('ホスト計画がない成功申告は受入できず、申告後の計画承認も拒否する', async t => {
  const f = await fixture(t);
  assert.ok((await f.claimResult({ revision: 3 })).body.result);
  await assert.rejects(f.approve(4), { status: 409 });
  assert.equal((await f.webCommand(4, 'accept', { proof: '成功申告のみ' }, operator)).status, 409);
  assert.equal((await f.item()).state, 'evidence-pending');
});

for (const leaseFirst of [false, true]) {
  pilotTest(`${leaseFirst ? '現行 lease' : '承認済み計画'}が先に失効すると、境界から本人の受入を拒否し回復確認を許可する`, async t => {
    const f = await fixture(t);
    const { snapshot, evidence } = await f.approve();
    let revision = 4;
    if (leaseFirst) {
      const progress = await f.call('tools/call', 'hub_execution_progress', f.command(revision, {
        runId: f.runId, fence: 1, summary: 'lease 短縮', leaseMs: 30000
      }));
      assert.equal(progress.body.result.structuredContent.revision, ++revision);
    }
    assert.ok((await f.claimResult({ revision })).body.result);
    await f.pilot.submit(evidence);
    const verified = await loadData(f.dataPath);
    const run = verified.workflow.items[0].runs.at(-1);
    const leaseUntil = Date.parse(run.leaseUntil), { expiresAt } = run.evidenceApproval.plan;
    assert.ok(leaseFirst ? leaseUntil < expiresAt : expiresAt < leaseUntil);
    const cutoff = leaseFirst ? leaseUntil : expiresAt;
    const accept = f.command(verified.revision, { operation: 'accept', proof: '期限境界の確認' });

    t.mock.timers.enable({ apis: ['Date'], now: cutoff - 1 });
    f.setCurrent({ ...snapshot, treeHash: beforeTreeHash });
    const before = await f.webPost('/api/execution', accept, operator);
    assert.equal(before.status, 409);
    assert.match((await before.json()).error, /一致しません/); // 期限判定を通過し、現行ツリーとの照合まで進む。
    f.setCurrent(snapshot);

    t.mock.timers.setTime(cutoff);
    const at = await f.webPost('/api/execution', accept, operator);
    assert.equal(at.status, 409);
    assert.match((await at.json()).error, /有効な証拠計画/);

    t.mock.timers.setTime(cutoff + 1);
    const reopened = await f.openWeb();
    const reloaded = await reopened.send('/api/tasks', { method: 'GET' });
    assert.equal(reloaded.status, 200);
    assert.deepEqual(await reloaded.json(), verified);
    assert.equal((await f.webPost('/api/execution', accept, operator, reopened)).status, 409);
    assert.deepEqual(await loadData(f.dataPath), verified);

    const recovery = f.command(verified.revision, { operation: 'reconcile', proof: '期限切れの旧試行を確認',
      retry: true, nextAction: '新しい試行' });
    assert.equal((await f.webPost('/api/execution', recovery, operator, reopened)).status, 200);
    assert.equal((await f.item()).state, 'ready');
  });
}
