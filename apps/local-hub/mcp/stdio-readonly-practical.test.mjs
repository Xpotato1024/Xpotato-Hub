import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execute, loadData, writeData } from '../storage/store.mjs';
import { createDispatcher } from './server.mjs';
import { createSession } from './stdio-readonly-session.mjs';

const get = 'hub_task_get';
const claim = 'hub_execution_claim';
const progress = 'hub_execution_progress';
const result = 'hub_execution_result';

async function openSession(dispatch, taskIds, agentId) {
  const receive = createSession({ dispatch, taskIds, agentId });
  let id = 0;
  const request = (method, params = {}) => receive({ jsonrpc: '2.0', id: ++id, method, params });
  const initialized = await request('initialize', {
    protocolVersion: '2025-11-25', clientInfo: { name: 'integration-check', version: '1' }, capabilities: {}
  });
  assert.equal(initialized.result.protocolVersion, '2025-11-25');
  await receive({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return { request, call: (name, args) => request('tools/call', { name, arguments: args }) };
}

function content(reply) {
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.isError, false);
  return reply.result.structuredContent;
}

function denied(reply) {
  assert.deepEqual(reply.result, {
    content: [{ type: 'text', text: 'Unable to complete the configured task operation.' }],
    isError: true
  });
}

test('scoped stdio agent uses owner approval, revisions and run ownership', async () => {
  const at = '2026-01-01T00:00:00.000Z';
  const task = {
    id: 'synthetic-task', project: 'Synthetic project', title: 'Synthetic task',
    status: '作業中', nextAction: 'wait for approval', owner: 'test-owner',
    deadline: null, verifiedAt: null, sourceUrl: null, progressThread: null, progressRef: null,
    notes: '', completionNote: '', updatedAt: at
  };
  const taskId = task.id;
  const data = { schemaVersion: 1, revision: 1, seededAt: at, updatedAt: at,
    sourceNote: 'Synthetic fixture', sourceThread: null, tasks: [task], history: [] };
  const approvedScope = 'Inspect synthetic data https://example.invalid/private';
  const root = await mkdtemp(join(tmpdir(), 'hub-stdio-practical-'));
  try {
    const dataPath = join(root, 'data.json');
    await writeData(dataPath, data);
    const dispatch = createDispatcher({ dataPath });
    const command = (revision, commandId) => ({ taskId, revision, commandId, reason: 'integration check' });
    await execute(dataPath, {
      ...command(1, 'owner-register'), operation: 'register', environment: 'local-future',
      authorizedKinds: ['agent'], scope: approvedScope, executionApproved: false, nextAction: 'wait for approval'
    });

    for (const invalid of ['', '*', 'Worker', 'worker\n', 'worker:other']) {
      assert.throws(() => createSession({ dispatch, taskIds: [taskId], agentId: invalid }), /Invalid agent identity/);
    }
    const readOnly = await openSession(dispatch, [taskId]);
    assert.deepEqual((await readOnly.request('tools/list')).result.tools.map(tool => tool.name), ['hub_tasks_list']);
    assert.deepEqual(content(await readOnly.call('hub_tasks_list', {})), {
      tasks: [{ id: taskId, executionState: 'waiting' }]
    });
    assert.equal((await readOnly.call(get, { taskId })).error.code, -32602);
    assert.equal((await readOnly.call(claim, command(2, 'default-claim'))).error.code, -32602);

    const agent = await openSession(dispatch, [taskId], 'worker-one');
    assert.deepEqual((await agent.request('tools/list')).result.tools.map(tool => tool.name),
      ['hub_tasks_list', get, claim, progress, result]);
    const other = await openSession(dispatch, [taskId], 'worker-two');
    const outside = await openSession(dispatch, [taskId === 'excluded' ? 'different' : 'excluded'], 'worker-one');
    assert.equal((await outside.call(get, { taskId })).error.code, -32602);
    assert.equal((await outside.call(claim, command(2, 'outside-claim'))).error.code, -32602);
    assert.equal((await agent.call(claim, { ...command(2, 'forged-claim'), actorId: 'local-owner' })).error.code, -32602);
    const unapproved = content(await agent.call(get, { taskId }));
    assert.equal(unapproved.id, taskId);
    assert.equal(Object.hasOwn(unapproved, 'scope'), false);
    denied(await agent.call(claim, command(2, 'unapproved-claim')));
    assert.equal((await loadData(dataPath)).revision, 2);

    await execute(dataPath, {
      ...command(2, 'owner-plan-human'), operation: 'plan', executionApproved: true, authorizedKinds: ['human'],
      approvalRef: 'test owner approval', waiting: null
    });
    denied(await agent.call(claim, command(3, 'wrong-kind-claim')));
    await execute(dataPath, {
      ...command(3, 'owner-plan-cloud'), operation: 'plan', environment: 'cloud-existing', authorizedKinds: ['agent']
    });
    const cloud = content(await agent.call(get, { taskId }));
    assert.equal(cloud.id, taskId);
    assert.equal(cloud.executionState, 'ready');
    assert.equal(cloud.revision, 4);
    assert.equal(Object.hasOwn(cloud, 'scope'), false);
    const cloudBefore = await loadData(dataPath);
    denied(await agent.call(claim, command(cloud.revision, 'cloud-claim')));
    assert.deepEqual(await loadData(dataPath), cloudBefore);

    await execute(dataPath, {
      ...command(cloud.revision, 'owner-plan-local'), operation: 'plan', environment: 'local-future'
    });
    const ready = content(await agent.call(get, { taskId }));
    assert.deepEqual(ready, {
      id: taskId,
      title: task.title,
      project: task.project,
      status: task.status,
      nextAction: task.nextAction,
      revision: 5,
      executionState: 'ready',
      scope: 'Inspect synthetic data [link]'
    });

    const claimArgs = command(ready.revision, 'agent-claim');
    const claimed = content(await agent.call(claim, claimArgs));
    assert.deepEqual(claimed, { revision: 6, runId: claimed.runId, fence: 1, replay: false });
    assert.match(claimed.runId, /^run_/);
    assert.equal(content(await agent.call(get, { taskId })).executionState, 'claimed');
    const active = { runId: claimed.runId, fence: claimed.fence, summary: 'started' };
    const progressArgs = { ...command(claimed.revision, 'agent-progress'), ...active };
    const resultArgs = {
      ...command(claimed.revision, 'agent-result'), ...active, summary: 'finished',
      outcome: 'success', nextAction: 'owner review https://example.invalid/private'
    };
    const localBefore = await loadData(dataPath);
    const expired = structuredClone(localBefore);
    expired.workflow.items[0].runs[0].leaseUntil = at;
    await writeData(dataPath, expired);
    assert.deepEqual(content(await agent.call(get, { taskId })), {
      ...ready, revision: claimed.revision, executionState: 'recovery'
    });

    const withdrawn = structuredClone(localBefore);
    withdrawn.workflow.items[0].executionApproved = false;
    await writeData(dataPath, withdrawn);
    const { scope: sanitizedScope, ...publicSummary } = ready;
    assert.deepEqual(content(await agent.call(get, { taskId })), {
      ...publicSummary, revision: claimed.revision, executionState: 'claimed'
    });

    // Exercise a stored run whose environment differs from its approved item.
    const mismatched = structuredClone(localBefore);
    mismatched.workflow.items[0].runs[0].environment = 'cloud-existing';
    await writeData(dataPath, mismatched);
    assert.deepEqual(content(await agent.call(get, { taskId })), {
      ...publicSummary, scope: sanitizedScope, revision: claimed.revision, executionState: 'claimed'
    });
    denied(await agent.call(progress, progressArgs));
    denied(await agent.call(result, resultArgs));
    assert.deepEqual(await loadData(dataPath), mismatched);
    await writeData(dataPath, localBefore);

    // Even with the correct task, revision, run and fence, a different actor cannot update it.
    denied(await other.call(progress, progressArgs));
    denied(await agent.call(progress, { ...progressArgs, fence: claimed.fence + 1 }));
    denied(await agent.call(progress, { ...progressArgs, revision: ready.revision }));
    assert.equal((await loadData(dataPath)).revision, claimed.revision);

    const updated = content(await agent.call(progress, progressArgs));
    assert.equal(updated.revision, 7);
    assert.equal(content(await agent.call(get, { taskId })).executionState, 'running');
    const beforeReconnect = await loadData(dataPath);
    const running = { ...ready, revision: updated.revision, executionState: 'running' };
    const reconnected = await openSession(createDispatcher({ dataPath }), [taskId], 'worker-one');
    const reply = await reconnected.call(get, { taskId });
    const restored = content(reply);
    assert.deepEqual(restored, {
      ...running,
      ownRun: {
        runId: claimed.runId,
        fence: claimed.fence,
        leaseUntil: beforeReconnect.workflow.items[0].runs[0].leaseUntil
      }
    });
    assert.deepEqual(reply.result.content, [{ type: 'text', text: JSON.stringify(restored) }]);
    assert.deepEqual(content(await other.call(get, { taskId })), running);
    assert.deepEqual((await readOnly.call(get, { taskId })).error, { code: -32602, message: 'Unknown tool' });
    assert.deepEqual(content(await readOnly.call('hub_tasks_list', {})), {
      tasks: [{ id: taskId, executionState: 'running' }]
    });
    assert.deepEqual(await loadData(dataPath), beforeReconnect);
    assert.deepEqual(content(await agent.call(claim, claimArgs)), { ...claimed, replay: true });

    const { runId, fence } = restored.ownRun;
    const currentResultArgs = {
      ...command(restored.revision, 'reconnected-result'), runId, fence,
      summary: 'finished', outcome: 'success', nextAction: 'owner review https://example.invalid/private'
    };
    denied(await other.call(result, currentResultArgs));
    denied(await reconnected.call(result, { ...currentResultArgs, fence: fence + 1 }));
    assert.deepEqual(content(await reconnected.call(result, currentResultArgs)), {
      revision: 8, runId, fence, replay: false
    });
    assert.deepEqual(content(await agent.call(get, { taskId })), {
      ...ready, revision: 8, executionState: 'verification', nextAction: 'owner review [link]'
    });
    assert.equal((await agent.call('hub_execution_accept', { ...command(8, 'agent-accept'), proof: 'reviewed' })).error.code, -32602);
    const persisted = await loadData(dataPath);
    assert.equal(persisted.revision, 8);
    assert.equal(persisted.tasks[0].status, task.status);
    assert.equal(persisted.workflow.items[0].state, 'verification');
    const runs = persisted.workflow.items[0].runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].id, runId);
    assert.equal(runs[0].fence, fence);
    assert.equal(runs[0].result.outcome, 'success');
    assert.equal(runs[0].review, undefined);
  } finally {
    await rm(root, { recursive: true });
  }
});
