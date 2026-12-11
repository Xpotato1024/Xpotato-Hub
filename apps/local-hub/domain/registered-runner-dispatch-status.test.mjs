import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { seed } from '../../../test/fixture.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { createDispatcher, protocolVersion } from '../mcp/server.mjs';
import { loadData, localProjectId, writeData } from '../storage/store.mjs';
import { createRegisteredRunnerDispatch } from './registered-runner-dispatch.mjs';
import { prepareRegisteredRunnerHandoff } from './registered-runner-handoff.mjs';
import { digest } from './workflow.mjs';

async function fixture(t, state) {
  const root = await mkdtemp(join(tmpdir(), 'dispatch-status-'));
  t.after(() => rm(root, { recursive: true }));
  const dataPath = join(root, 'tasks.json');
  const data = structuredClone(seed), task = data.tasks[0], taskId = task.id;
  const now = Date.UTC(2026, 11, 12), at = new Date(now).toISOString();
  const leaseUntil = new Date(now + 60_000).toISOString();
  const projectId = localProjectId(task.project);
  const principal = { id:'fixture-orch', role:'orchestrator', kind:'agent', projectId, taskIds:[taskId] };
  const policy = { environment:'local-future', scope:'fixture-scope', approvalRef:'fixture-approval' };
  const run = { id:'fixture-run', fence:1, actor:{id:principal.id,kind:principal.kind}, ...policy,
    startedAt:at, leaseUntil, progress:[], result:null, reconciledAt:null };
  const item = { taskId, state:'running', ...policy, executionApproved:true, authorizedKinds:['agent'],
    updatedAt:at, nextAction:task.nextAction, waiting:null, runs:[run] };
  const binding = { taskId, projectId, ticketId:'fixture-ticket', runId:run.id, fence:run.fence,
    actorId:principal.id, ...policy, intentRef:'fixture-intent', planVersion:1, runnerId:'fixture-runner',
    fingerprint:Array(32).fill('AB').join(':'), repoId:'fixture-repo', expectedSha:'a'.repeat(40), profile:GIT_PROFILE };
  const ticket = { binding, expiresAtMs:Date.parse(leaseUntil) };
  const approved = { principal, ticket, planVersion:binding.planVersion, intentRef:binding.intentRef };
  const { packet } = prepareRegisteredRunnerHandoff({ candidate:binding, ticket, nowMs:now,
    live:{ task, item, projectId, ...approved } });
  const queued = { workId:packet.workId, attemptId:'fixture-attempt', runner:binding.runnerId,
    repoId:binding.repoId, expectedSha:binding.expectedSha, startedAt:now, completedAt:null, result:null,
    reconciliation:null, expiredAtMs:null };
  const row = { packet, state, attemptId:state === 'accepted' ? queued.attemptId : null };
  data.workflow = { version:1, items:[item], registeredGitHandoffs:[row], commands:[], events:[] };
  await writeData(dataPath, data);

  let lookup = () => approved;
  let journalUnavailable = false;
  const forbidden = () => assert.fail('Status read called a Runner command');
  const queue = { dispatchRegisteredGit:forbidden, start:forbidden, result:forbidden, status:forbidden,
    readRegisteredGit(workId) {
      assert.equal(workId, packet.workId);
      if (journalUnavailable) throw new Error('Fixture private path and SQLite busy');
      return structuredClone(queued);
    } };
  const registeredDispatch = createRegisteredRunnerDispatch({ dataPath, queue, clock:() => now,
    async readStandingTicket(selector) {
      assert.deepEqual(selector, { projectId, taskId, ticketId:binding.ticketId });
      return lookup();
    } });
  const dispatch = createDispatcher({ dataPath, registeredDispatch });
  async function check(expectedState, reason) {
    const before = await loadData(dataPath);
    const response = await dispatch({ jsonrpc:'2.0', id:1, method:'tools/call', params:{
      name:'hub_registered_dispatch_status', arguments:{taskId}, _meta:{
        'io.modelcontextprotocol/protocolVersion':protocolVersion, 'io.modelcontextprotocol/clientCapabilities':{}
      } } }, principal);
    const expected = { taskId, kind:'fixed-git-preflight', state:expectedState, ...(reason ? { reason } : {}) };
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, false);
    assert.deepEqual(response.result.structuredContent, expected);
    assert.deepEqual(response.result.content, [{ type:'text', text:JSON.stringify(expected) }]);
    assert.deepEqual(await loadData(dataPath), before);
  }
  return { check, row, run, item, queued, at, now, save:() => writeData(dataPath, data),
    cancelOnLookup() { lookup = () => {
      queued.reconciliation = { status:'reconciled', disposition:'stopped-confirmed', reconciledAt:now };
      return approved;
    }; },
    failJournal() { journalUnavailable = true; },
    revoke() { lookup = () => null; } };
}

for (const state of ['accepted', 'pending']) {
  test(`dispatch status reflects cancellation during ticket lookup (${state} handoff)`, async t => {
    const f = await fixture(t, state);
    if (state === 'accepted') await f.check('start-recorded');
    else await f.check('pending', 'acceptance-unconfirmed');
    f.cancelOnLookup();
    await f.check('blocked', 'records-unconfirmed');
  });
}

test('dispatch status preserves a recorded result through revocation and a replacement fence', async t => {
  const f = await fixture(t, 'accepted');
  const { row, run, item, queued, at, now } = f;
  queued.completedAt = now;
  queued.result = { status:'matched', headSha:row.packet.binding.expectedSha, dirty:false };
  run.result = { outcome:'success', at, summary:'Fixture result', evidenceUrls:[] };
  item.state = 'verification';
  row.resultReceipt = { completedAt:now, resultDigest:digest(queued.result), resultKind:'matched', command:{
    operation:'result', taskId:item.taskId, runId:run.id, fence:run.fence, actorId:run.actor.id,
    commandId:'runner-result-' + row.packet.workId, at
  } };
  await f.save();
  await f.check('result-recorded');
  f.failJournal();
  await f.check('blocked', 'records-unconfirmed');
  f.revoke();
  await f.check('blocked', 'authorization-unconfirmed');

  run.reconciledAt = at;
  run.reconciliation = { proof:'Fixture confirmation', retry:true };
  item.state = 'ready';
  await f.save();
  await f.check('unrecorded', 'no-current-run');
  item.runs.push({ ...run, id:'fixture-replacement', fence:2, result:null, reconciledAt:null, reconciliation:null });
  item.state = 'claimed';
  await f.save();
  await f.check('unrecorded', 'no-confirmed-dispatch');
});

test('unavailable Runner journal maps to named blocked state without disclosing errors', async t => {
  for (const state of ['accepted','pending']) {
    const f = await fixture(t, state);
    f.failJournal();
    await f.check('blocked', 'records-unconfirmed');
  }
});
