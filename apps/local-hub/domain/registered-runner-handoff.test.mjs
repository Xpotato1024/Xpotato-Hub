import assert from 'node:assert/strict';
import test from 'node:test';
import { applyCommand, localHuman } from './workflow.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { prepareRegisteredRunnerHandoff, verifyRegisteredRunnerHandoff } from './registered-runner-handoff.mjs';

const start = Date.UTC(2026, 0, 4);
const reason = 'bounded registered preflight fixture';

function fixture() {
  const task = { id: 'research-task', status: '準備済', nextAction: 'verify exact inputs' };
  const canonical = { tasks: [task], revision: 1 };
  const principal = { id: 'coordinator', kind: 'agent', role: 'orchestrator', taskIds: [task.id], allowedEnvironments: ['LLM-01'] };
  const environment = 'LLM-01', approvalRef = 'approval-1', scope = 'repo-read';
  const op = (operation, extra, actor, at = start) => {
    const result = applyCommand(canonical, {
      operation, taskId: task.id, commandId: `command-${canonical.revision}`, revision: canonical.revision,
      reason, ...extra,
    }, actor, new Date(at));
    canonical.revision++;
    return result;
  };
  op('register', { environment, authorizedKinds: ['agent'], scope, approvalRef,
    executionApproved: true, nextAction: task.nextAction }, localHuman);
  op('claim', { leaseMs: 30_000 }, principal);

  const live = { principal, task, item: canonical.workflow.items[0], projectId: 'project-research',
    planVersion: 1, intentRef: 'intent-1' };
  const { id: runId, fence } = live.item.runs.at(-1);
  const fp = 'AB:'.repeat(31) + 'AB';
  const candidate = { taskId: task.id, projectId: live.projectId, actorId: principal.id,
    environment, approvalRef, scope, intentRef: live.intentRef, planVersion: live.planVersion, runId, fence,
    ticketId: 'ticket-1', runnerId: 'runner-1', fingerprint: fp,
    repoId: 'fixture-repo', expectedSha: 'a'.repeat(40), profile: GIT_PROFILE };
  const ticket = { binding: structuredClone(candidate), expiresAtMs: start + 60_000 };
  const peer = { runnerId: candidate.runnerId, fingerprint: fp, validFromMs: start - 1, validToMs: start + 65_000 };
  return { candidate, live, ticket, nowMs: start, peer, op };
}

test('trusted typed candidate binds one packet to the preserved existing Hub lease', () => {
  const context = fixture();
  const first = prepareRegisteredRunnerHandoff(context);
  assert.equal(first.kind, 'prepare');
  assert.match(first.packet.workId, /^handoff-[a-f0-9]{56}$/u);
  assert.equal(first.packet.expiresAtMs, start + 30_000);
  assert.deepEqual(first.packet.binding, context.candidate);
  assert.deepEqual(prepareRegisteredRunnerHandoff(context), first);
  const queued = { ...context, prior: { packet: first.packet, state: 'pending' } };
  assert.deepEqual(prepareRegisteredRunnerHandoff(queued), { ...first, kind: 'replay', state: 'pending' });
  assert.throws(() => verifyRegisteredRunnerHandoff(first.packet, queued), /runner-start-binding/);
  const accepted = { ...queued, prior: { ...queued.prior, state: 'accepted' } };
  assert.deepEqual(verifyRegisteredRunnerHandoff(first.packet, accepted), first.packet);
  const forged = { ...first.packet, expiresAtMs: first.packet.expiresAtMs - 1 };
  assert.throws(() => verifyRegisteredRunnerHandoff(forged, accepted), /runner-start-binding/);
  assert.throws(() => verifyRegisteredRunnerHandoff(first.packet, { ...accepted,
    peer: { ...accepted.peer, fingerprint: 'CC:'.repeat(31) + 'CC' } }), /runner-peer-mismatch/);
});

test('only an exact approved ticket can replay; re-planning cannot overwrite the same lease', () => {
  const f = fixture();
  const { packet } = prepareRegisteredRunnerHandoff(f);
  const prior = { packet, state: 'pending' };
  for (const change of [
    { runnerId: 'runner-2' }, { repoId: 'another-repo' }, { expectedSha: 'b'.repeat(40) },
    { fingerprint: 'CD:'.repeat(31) + 'CD' }, { ticketId: 'ticket-2' },
  ]) {
    const candidate = { ...f.candidate, ...change };
    assert.throws(() => prepareRegisteredRunnerHandoff({ ...f, candidate, prior }), /runner-ticket-unapproved/);
    assert.throws(() => prepareRegisteredRunnerHandoff({ ...f, candidate, prior,
      ticket: { ...f.ticket, binding: candidate } }), /runner-run-already-bound/);
  }
  for (const change of [{ command: 'read arbitrary file' }, { expectedSha: 'a'.repeat(7) },
    { profile: 'another-profile' }, { repoId: '../other' }, { scope: '*' }]) {
    assert.throws(() => prepareRegisteredRunnerHandoff({ ...f, candidate: { ...f.candidate, ...change }, prior }));
  }
  assert.throws(() => prepareRegisteredRunnerHandoff({ ...f, candidate: { ...f.candidate, planVersion: 2 }, prior }),
    /runner-source-lease-mismatch/);
});

test('the exact expiry boundary, revoked role, foreign project and stale fence all fail closed', () => {
  const f = fixture();
  const original = prepareRegisteredRunnerHandoff(f).packet;
  const prior = { packet: original, state: 'accepted' };
  assert.throws(() => prepareRegisteredRunnerHandoff({ ...f, prior, nowMs: start + 30_000 }),
    /runner-source-lease-mismatch/);
  assert.throws(() => prepareRegisteredRunnerHandoff({ ...f, prior, nowMs: start + 7_000,
    ticket: { ...f.ticket, expiresAtMs: start + 7_000 } }), /runner-ticket-unapproved/);
  assert.throws(() => prepareRegisteredRunnerHandoff({ ...f, prior, live: { ...f.live, projectId: 'other-project' } }),
    /runner-source-lease-mismatch/);
  assert.throws(() => prepareRegisteredRunnerHandoff({ ...f, prior,
    live: { ...f.live, principal: { ...f.live.principal, role: 'worker' } } }), /runner-orchestrator-unconfirmed/);
  assert.throws(() => verifyRegisteredRunnerHandoff(original, { ...f, prior,
    peer: { ...f.peer, validToMs: start } }), /runner-peer-mismatch/);

  f.op('progress', { runId: f.candidate.runId, fence: f.candidate.fence,
    summary: 'lease kept alive', leaseMs: 60_000 }, f.live.principal, start + 10_000);
  assert.deepEqual(prepareRegisteredRunnerHandoff({ ...f, prior, nowMs: start + 11_000 }).packet, original);
  assert.throws(() => prepareRegisteredRunnerHandoff({ ...f, prior, nowMs: start + 30_000 }),
    /runner-handoff-no-longer-live/);
});

test('replacement needs a different live Hub fence and a terminal old Runner record', () => {
  const f = fixture();
  const original = prepareRegisteredRunnerHandoff(f).packet;
  f.op('reconcile', { proof: 'runner stopped', retry: true, nextAction: 'try again' }, localHuman, start + 100);
  assert.throws(() => verifyRegisteredRunnerHandoff(original,
    { ...f, nowMs: start + 100, prior: { packet: original, state: 'accepted' } }), /runner-source-lease-mismatch/);
  f.op('claim', { leaseMs: 30_000 }, f.live.principal, start + 200);
  const run = f.live.item.runs.at(-1);
  const candidate = { ...f.candidate, runId: run.id, fence: run.fence, ticketId: 'ticket-2' };
  const context = { ...f, candidate, ticket: { ...f.ticket, binding: candidate }, nowMs: start + 201 };
  for (const state of ['pending', 'accepted']) {
    assert.throws(() => prepareRegisteredRunnerHandoff({ ...context, prior: { packet: original, state } }),
      /runner-previous-work-unresolved/);
  }
  const next = prepareRegisteredRunnerHandoff({ ...context, prior: { packet: original, state: 'reconciled' } });
  assert.equal(next.kind, 'replace');
  assert.equal(next.replaces, original.workId);
  assert.notEqual(next.packet.workId, original.workId);
  assert.throws(() => verifyRegisteredRunnerHandoff(original, { ...context,
    prior: { packet: next.packet, state: 'accepted' } }), /runner-source-lease-mismatch/);
});
