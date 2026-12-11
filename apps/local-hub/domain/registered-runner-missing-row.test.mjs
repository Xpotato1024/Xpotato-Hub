import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openHub } from '../../local-runner/storage.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { execute, loadData, localProjectId, writeData } from '../storage/store.mjs';
import { createRegisteredRunnerDispatch } from './registered-runner-dispatch.mjs';

test('an expired and reconciled pending handoff with no SQLite insert does not strand the next fence', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'dispatch-missing-row-'));
  const dataPath = join(tmp, 'tasks.json'), dbPath = join(tmp, 'runner.sqlite');
  let ms = Date.parse('2026-12-11T08:00:00.000Z');
  const clock = () => ms;
  let queue = openHub(dbPath, clock);
  t.after(async () => { queue.close(); await rm(tmp, { recursive: true, force: true }); });
  const project = 'Fixture project', taskId = 'fixture-task', runnerId = 'fixture-runner', repoId = 'fixture-repo';
  const at = new Date(ms).toISOString();
  const actor = { kind: 'agent', role: 'orchestrator', id: 'fixture-orchestrator', taskIds: [taskId] };
  const identity = { fingerprint: Array(32).fill('AB').join(':'), validFrom: ms - 1000, validTo: ms + 300_000 };
  queue.join(identity, queue.invite(runnerId).token);
  queue.approve(runnerId, identity.fingerprint);
  queue.approveGit(runnerId, identity.fingerprint, repoId);
  await writeData(dataPath, {
    schemaVersion: 1, revision: 1, seededAt: at, updatedAt: at, sourceNote: 'synthetic fixture', sourceThread: null, history: [],
    tasks: [{ id: taskId, project, status: '\u672a\u78ba\u8a8d', title: 'fixture checkout', owner: 'fixture', nextAction: 'run fixture',
      updatedAt: at, deadline: null, verifiedAt: null, sourceUrl: null, progressThread: null, progressRef: null, notes: '', completionNote: '' }],
  });
  const op = async (operation, fields, principal) => {
    const { revision } = await loadData(dataPath);
    return execute(dataPath, { taskId, revision, operation, commandId: 'fixture-' + revision, reason: 'fixture', ...fields },
      principal, { now: new Date(ms).toISOString() });
  };
  const policy = { environment: 'LLM-01', scope: 'git-preflight-readonly', approvalRef: 'fixture-approval',
    executionApproved: true, authorizedKinds: ['agent'], nextAction: 'run fixture' };
  await op('register', policy);
  const oldRun = (await op('claim', { leaseMs: 30_000 }, actor)).receipt;
  const grant = (run, ticketId) => {
    const binding = { runId: run.runId, fence: run.fence, ticketId, planVersion: 1,
      projectId: localProjectId(project), taskId, actorId: actor.id, approvalRef: policy.approvalRef, environment: policy.environment,
      scope: policy.scope, intentRef: 'fixture-intent', runnerId, fingerprint: identity.fingerprint, repoId,
      expectedSha: 'a'.repeat(40), profile: GIT_PROFILE };
    return { principal: actor, ticket: { binding, expiresAtMs: ms + 120_000 }, planVersion: 1, intentRef: 'fixture-intent' };
  };
  const standing = new Map([['old-ticket', grant(oldRun, 'old-ticket')]]);
  const lookup = ({ ticketId, projectId, taskId: selected }) =>
    projectId === localProjectId(project) && selected === taskId ? standing.get(ticketId) : null;
  const broken = createRegisteredRunnerDispatch({ dataPath, clock, readStandingTicket: lookup,
    queue: { ...queue, dispatchRegisteredGit() { throw new Error('injected crash before SQLite insert'); } } });
  await assert.rejects(broken.submit({ taskId, ticketId: 'old-ticket' }, actor), /before SQLite insert/);
  const old = (await loadData(dataPath)).workflow.registeredGitHandoffs[0];
  assert.equal(old.state, 'pending');
  assert.equal(old.attemptId, null);
  assert.equal(queue.readRegisteredGit(old.packet.workId), null);
  queue.close();
  queue = openHub(dbPath, clock);
  assert.equal(queue.readRegisteredGit(old.packet.workId), null);
  const controller = createRegisteredRunnerDispatch({ dataPath, queue, clock, readStandingTicket: lookup });

  ms += 100;
  await op('progress', { runId: oldRun.runId, fence: oldRun.fence, summary: 'renew fixture', leaseMs: 45_000 }, actor);
  const renewedDeadline = Date.parse((await loadData(dataPath)).workflow.items[0].runs[0].leaseUntil);
  assert.ok(renewedDeadline > old.packet.expiresAtMs);
  ms += 400;
  await op('reconcile', { proof: 'fixture owner observed no process', retry: true, nextAction: 'retry fixture' });
  const currentRun = (await op('claim', { leaseMs: 60_000 }, actor)).receipt;
  assert.equal(currentRun.fence, oldRun.fence + 1);
  standing.set('new-ticket', grant(currentRun, 'new-ticket'));
  const beforeReplacement = await loadData(dataPath);
  await assert.rejects(controller.submit({ taskId, ticketId: 'new-ticket' }, actor), /runner-previous-work-unresolved/);
  assert.deepEqual(await loadData(dataPath), beforeReplacement);
  ms = old.packet.expiresAtMs;
  await assert.rejects(controller.submit({ taskId, ticketId: 'new-ticket' }, actor), /runner-previous-work-unresolved/);
  assert.deepEqual(await loadData(dataPath), beforeReplacement);
  ms = renewedDeadline;
  const newGrant = standing.get('new-ticket');
  standing.delete('new-ticket');
  await assert.rejects(controller.submit({ taskId, ticketId: 'new-ticket' }, actor), { status: 403 });
  assert.deepEqual(await loadData(dataPath), beforeReplacement);
  standing.set('new-ticket', newGrant);
  await assert.rejects(controller.submit({ taskId, ticketId: 'old-ticket' }, actor), /runner-source-lease-mismatch/);
  const accepted = await controller.submit({ taskId, ticketId: 'new-ticket' }, actor);
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.fence, currentRun.fence);
  assert.notEqual(accepted.workId, old.packet.workId);
  assert.deepEqual(await controller.submit({ taskId, ticketId: 'new-ticket' }, actor), accepted);
  assert.equal(queue.readRegisteredGit(old.packet.workId), null);
  assert.equal(queue.inspect().tasks.length, 1);
  assert.equal((await loadData(dataPath)).workflow.registeredGitHandoffs.length, 2);

  const assigned=queue.claim(identity,undefined,GIT_PROFILE);
  assert.equal(assigned.attemptId,accepted.attemptId);
  await controller.start(identity,accepted.workId,accepted.attemptId);
  const reporting={status:'error',code:'git-exit'};
  const beforeResult=await loadData(dataPath);
  await assert.rejects(controller.result(identity,accepted.workId,accepted.attemptId,{}),{status:400});
  assert.equal(queue.readRegisteredGit(accepted.workId).completedAt,null);
  assert.deepEqual(await loadData(dataPath),beforeResult);
  ms+=100;
  const damagedRead=createRegisteredRunnerDispatch({ dataPath, clock, readStandingTicket: lookup,
    queue:{...queue,readRegisteredGit(id) {
      const current=queue.readRegisteredGit(id);
      return current?.result ? {...current,result:{}} : current;
    }} });
  await assert.rejects(damagedRead.result(identity,accepted.workId,accepted.attemptId,reporting),
    /registered-runner-terminal-result-invalid/);
  assert.deepEqual(await loadData(dataPath),beforeResult);
  assert.deepEqual(queue.readRegisteredGit(accepted.workId).result,reporting);
  const receipt=await controller.result(identity,accepted.workId,accepted.attemptId,reporting);
  const failed=await loadData(dataPath);
  assert.equal(failed.revision,beforeResult.revision+1);
  assert.equal(failed.workflow.items[0].state,'failed');
  assert.equal(failed.workflow.items[0].runs.at(-1).result.outcome,'failed');
  const committed=failed.workflow.registeredGitHandoffs.at(-1).resultReceipt;
  assert.equal(committed.resultKind,'error');
  assert.equal(committed.command.fence,currentRun.fence);
  assert.equal(committed.command.runId,currentRun.runId);
  assert.deepEqual(await controller.result(identity,accepted.workId,accepted.attemptId,reporting),receipt);
  assert.deepEqual(await loadData(dataPath),failed);
});
