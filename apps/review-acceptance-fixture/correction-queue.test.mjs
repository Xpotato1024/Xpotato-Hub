import assert from 'node:assert/strict'
import test from 'node:test'
import { applyCorrection } from './correction-queue.mjs'

const locator = { projectId: 'project-example', repositoryId: 'repo-example', taskId: 'task-example' }
const target = {
  ...locator, prId: 'pr-55', reviewId: 'review-example', reviewedRevision: 7,
  headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
}
const review = {
  ...target, authorId: 'original-submitter', runId: 'submitted-run', fence: 3,
  resultId: 'private-result-reference',
}
const ref = { ...locator, requestId: 'return-example' }
const policy = { mode: 'mediated', version: 4, residentId: 'desk', recipientId: 'router' }
const direct = { mode: 'direct', version: 5, recipientId: policy.recipientId }
const context = (role, id) => ({
  actor: { role, id, scope: target, correctionGrant: true }, review, current: target,
})
const human = { ...context('human', 'reviewer'), routePolicy: policy }
const resident = context('resident', policy.residentId)
const orchestrator = context('orchestrator', policy.recipientId)
const queue = {
  ...ref, operation: 'queue', commandId: 'queue-example', target,
  feedback: '合成の差し戻し原文', findingId: 'finding-example',
}
const read = { ...ref, operation: 'read' }
const release = {
  ...ref, operation: 'release', commandId: 'release-example', expectedVersion: 1,
  mode: 'resident', recipientId: policy.recipientId, note: '合成の窓口追記',
}
const override = {
  ...ref, operation: 'release', commandId: 'override-example', expectedVersion: 1,
  mode: 'human_direct', recipientId: policy.recipientId,
}
const assignment = {
  ...ref, target, id: 'assignment-example', releaseCommandId: release.commandId,
  runnerId: 'runner-example', workerId: 'subsequent-worker', hostId: 'host-example',
  recipientId: policy.recipientId, executionAllowed: true,
}
const activeRun = {
  ...ref, target, assignmentId: assignment.id, runnerId: assignment.runnerId, workerId: assignment.workerId,
  hostId: assignment.hostId, recipientId: assignment.recipientId, runId: 'correction-run', fence: 4, status: 'active',
}
const runner = { ...context('runner', assignment.runnerId), assignment, activeRun }
const runnerRead = { ...read, runId: activeRun.runId, fence: activeRun.fence }
const ack = { ...runnerRead, operation: 'ack', commandId: 'ack-example', expectedVersion: 2 }
const json = value => JSON.parse(JSON.stringify(value))
const queued = () => applyCorrection([], human, queue)
const released = () => applyCorrection(queued().state, resident, release)
const readAs = (state, ctx) => applyCorrection(state, ctx, read)
const unavailable = /^Error: request unavailable$/
const conflict = /conflict/

test('registration preserves the original review and policy across snapshots and replays', () => {
  const input = json(queue)
  const settings = json(human)
  const { state, result } = applyCorrection([], settings, input)
  input.feedback = '変更'
  settings.routePolicy.recipientId = '変更'
  settings.review.resultId = '変更'

  assert.deepEqual(result, {
    state: 'awaiting_intake', receipt: { ...ref, commandId: queue.commandId, version: 1 },
  })
  const [saved] = state
  assert.deepEqual(saved.request.review, review)
  assert.equal(saved.request.feedback, queue.feedback)
  assert.equal(saved.request.findingId, queue.findingId)
  assert.equal(saved.request.reviewerId, human.actor.id)
  assert.deepEqual(saved.route, policy)
  assert.equal(saved.releaseReceipt, null)
  assert.equal(saved.acknowledgementReceipt, null)
  const restored = json(state)
  assert.deepEqual(applyCorrection(restored, { ...human, routePolicy: direct }, queue), { state: restored, result })
  result.receipt.version = 999
  assert.equal(applyCorrection(restored, human, queue).result.receipt.version, 1)
  for (const change of [{ feedback: '変更' }, { findingId: 'other' }, { requestId: 'other' },
    { commandId: 'another-command' }, { requestId: 'another-request', commandId: 'another-command' }]) {
    assert.throws(() => applyCorrection(restored, human, { ...queue, ...change }), conflict)
  }
  assert.throws(() => applyCorrection(restored, context('human', 'other-reviewer'), queue), conflict)
})

test('pending visibility is role-scoped, exact for the orchestrator, and read-only', () => {
  const { state } = queued()
  const before = json(state)
  for (const ctx of [human, resident]) {
    const view = readAs(state, ctx)
    assert.equal(view.state, state)
    assert.equal(view.result.request.feedback, queue.feedback)
    view.result.request.feedback = '変更'
  }
  const pending = { ...ref, state: 'awaiting_intake' }
  assert.deepEqual(readAs(state, orchestrator).result, pending)
  // The same identity can be named on both sides without inheriting the resident role.
  const dualRolePolicy = { ...policy, residentId: orchestrator.actor.id }
  const dual = applyCorrection([], { ...human, routePolicy: dualRolePolicy }, queue).state
  assert.deepEqual(readAs(dual, orchestrator).result, pending)
  assert.throws(() => applyCorrection(dual, orchestrator, release), unavailable)

  for (const ctx of [context('resident', 'other'), context('orchestrator', 'other'),
    context('runner', 'host-example'), runner, { ...human, actor: { ...human.actor, correctionGrant: false } }]) {
    for (const snapshot of [state, []]) {
      assert.throws(() => applyCorrection(snapshot, ctx, runnerRead), unavailable)
    }
  }
  assert.throws(() => applyCorrection(state, context('resident', 'other'), release), unavailable)
  assert.throws(() => applyCorrection(state, orchestrator, override), unavailable)
  assert.throws(() => applyCorrection(state, orchestrator, { ...read, operation: 'claim' }), /unsupported operation/)
  assert.deepEqual(state, before)
})

test('resident release freezes the destination and keeps the original and attributed note separate', () => {
  const input = json(release)
  const pending = queued().state
  const result = applyCorrection(pending, { ...resident, routePolicy: { ...direct, recipientId: 'new-router' } }, input)
  input.note = '変更'
  result.result.receipt.recipientId = '変更'

  const restored = json(result.state)
  const view = readAs(restored, orchestrator)
  assert.equal(view.result.state, 'released')
  assert.equal(view.result.request.feedback, queue.feedback)
  assert.deepEqual(view.result.addendum, { text: release.note, actorId: resident.actor.id, role: 'resident' })
  assert.equal(view.result.releaseReceipt.recipientId, policy.recipientId)
  assert.equal(view.result.releaseReceipt.mode, 'resident')
  assert.equal(view.result.acknowledgementReceipt, null)
  view.result.addendum.text = '変更'
  view.result.request.review.resultId = '変更'
  assert.equal(readAs(restored, orchestrator).result.addendum.text, release.note)
  assert.equal(readAs(restored, orchestrator).result.request.review.resultId, review.resultId)
  assert.throws(() => readAs(restored, context('orchestrator', 'new-router')), unavailable)
  assert.equal(pending[0].releaseReceipt, null)
})

test('human override is explicit and direct submit requires the configured destination', () => {
  let { state } = queued()
  state = json(state)
  const reconnected = { ...orchestrator, now: '2099-01-01T00:00:00Z' }
  assert.deepEqual(readAs(state, reconnected), { state, result: { ...ref, state: 'awaiting_intake' } })
  assert.throws(() => applyCorrection(state, human, { ...override, mode: undefined }), /invalid release/)
  assert.throws(() => applyCorrection(state, human, { ...override, recipientId: 'other' }), /invalid release/)
  assert.throws(() => applyCorrection(state, human, { ...override, note: '偽の窓口追記' }), /invalid release/)
  const handed = applyCorrection(state, human, override)
  assert.equal(handed.result.receipt.mode, 'human_direct')
  assert.equal(readAs(handed.state, orchestrator).result.addendum, null)

  const directContext = { ...human, routePolicy: direct }
  const immediate = { ...queue, releaseTo: direct.recipientId }
  assert.equal(applyCorrection([], directContext, queue).result.state, 'awaiting_intake')
  assert.throws(() => applyCorrection([], human, immediate), /invalid release/)
  assert.throws(() => applyCorrection([], directContext, { ...immediate, releaseTo: 'other' }), /invalid release/)
  const empty = []
  assert.throws(() => applyCorrection(empty, { ...human, routePolicy: undefined }, immediate), /invalid route/)
  assert.deepEqual(empty, [])
  const directResult = applyCorrection(empty, directContext, immediate)
  assert.equal(directResult.result.state, 'released')
  assert.equal(directResult.result.receipt.version, 2)
  assert.equal(directResult.result.releaseReceipt.mode, 'human_direct')
  assert.deepEqual(applyCorrection(json(directResult.state), directContext, immediate).result, directResult.result)
  const directRunner = { ...runner, assignment: { ...assignment, releaseCommandId: immediate.commandId } }
  assert.equal(applyCorrection(directResult.state, directRunner, runnerRead).result.request.feedback, queue.feedback)
})

test('competing releases have one winner in either order and replay survives lost responses', () => {
  for (const [first, second] of [[[resident, release], [human, override]], [[human, override], [resident, release]]]) {
    const firstWrite = applyCorrection(queued().state, ...first)
    const restored = json(firstWrite.state)
    assert.deepEqual(applyCorrection(restored, ...first), { state: restored, result: firstWrite.result })
    const incomplete = json(restored)
    delete incomplete[0].releaseReceipt.recipientId
    assert.throws(() => applyCorrection(incomplete, ...first), unavailable)
    assert.throws(() => applyCorrection(restored, ...second), conflict)
    assert.throws(() => applyCorrection(restored, first[0], { ...first[1], expectedVersion: 2 }), conflict)
    const revoked = { ...first[0], actor: { ...first[0].actor, correctionGrant: false } }
    assert.throws(() => applyCorrection(restored, revoked, first[1]), unavailable)
    assert.equal(restored[0].releaseReceipt.commandId, first[1].commandId)
    assert.equal(restored[0].addendum?.text, first[1].note)
    assert.equal(restored[0].acknowledgementReceipt, null)
    assert.throws(() => applyCorrection([], ...first), unavailable)
    assert.deepEqual(restored, firstWrite.state)
  }
})

test('stale head, base, review identity and version cannot be substituted and repo is private', () => {
  const pending = queued().state
  const handed = released().state
  for (const change of [{ headSha: 'c'.repeat(40) }, { baseSha: 'd'.repeat(40) },
    { prId: 'pr-other' }, { reviewId: 'replacement' }, { reviewedRevision: 8 }]) {
    const current = { ...target, ...change }
    assert.throws(() => applyCorrection([], human, { ...queue, target: current }), /stale review/)
    for (const [state, ctx, command] of [[pending, human, queue], [pending, resident, release],
      [handed, orchestrator, read], [handed, runner, runnerRead], [handed, runner, ack]]) {
      assert.throws(() => applyCorrection(state, { ...ctx, current }, command), unavailable)
      assert.throws(() => applyCorrection(state, { ...ctx, current, review: { ...review, ...change },
        actor: { ...ctx.actor, scope: current } }, command), unavailable)
    }
  }
  const otherRepo = { repositoryId: 'other-repo' }
  const otherTarget = { ...target, ...otherRepo }
  const otherCtx = ctx => ({
    ...ctx, current: otherTarget, review: { ...review, ...otherRepo },
    actor: { ...ctx.actor, scope: otherTarget },
  })
  for (const [state, ctx, command] of [[pending, orchestrator, read], [pending, resident, release],
    [handed, runner, runnerRead], [handed, runner, ack]]) {
    assert.throws(() => applyCorrection(state, otherCtx(ctx), { ...command, ...otherRepo }), unavailable)
  }
  assert.throws(() => applyCorrection([], human, { ...queue, ...otherRepo }), unavailable)
  const otherQueue = { ...queue, ...otherRepo, target: otherTarget, requestId: 'other-request', commandId: 'other-queue' }
  assert.equal(applyCorrection(pending, otherCtx(human), otherQueue).state.length, 2)
  assert.equal(pending[0].request.review.repositoryId, target.repositoryId)
})

test('assigned Runner reads for its eligible worker without claiming, then acknowledges once across JSON restart', () => {
  const { state } = released()
  const restored = json(state)
  const view = applyCorrection(restored, runner, runnerRead)
  assert.equal(view.state, restored)
  assert.equal(view.result.request.feedback, queue.feedback)
  assert.equal(view.result.acknowledgementReceipt, null)
  assert.equal(restored[0].acknowledgementReceipt, null)
  const write = applyCorrection(restored, runner, ack)
  const restarted = json(write.state)
  assert.deepEqual(write.result, {
    state: 'acknowledged',
    receipt: { ...ref, commandId: ack.commandId, version: 3, actorId: assignment.runnerId,
      assignmentId: assignment.id, workerId: assignment.workerId, hostId: assignment.hostId,
      runId: activeRun.runId, fence: activeRun.fence },
  })
  assert.deepEqual(applyCorrection(restarted, runner, ack), { state: restarted, result: write.result })
  assert.throws(() => applyCorrection(restarted, { ...runner, activeRun: null }, ack), unavailable)
  const incomplete = json(restarted)
  delete incomplete[0].acknowledgementReceipt.runId
  assert.throws(() => applyCorrection(incomplete, runner, ack), unavailable)
  assert.equal(applyCorrection(restarted, runner, runnerRead).result.acknowledgementReceipt.commandId, ack.commandId)
  assert.throws(() => applyCorrection(restarted, runner, { ...ack, expectedVersion: 3 }), conflict)
  assert.throws(() => applyCorrection(restarted, runner, { ...ack, commandId: 'new-ack' }), conflict)
  const later = { ...activeRun, runId: 'later', fence: 5 }
  const laterContext = { ...runner, activeRun: later }
  const laterAck = { ...ack, commandId: 'later-command', runId: later.runId, fence: later.fence }
  const laterWins = json(applyCorrection(restored, laterContext, laterAck).state)
  assert.throws(() => applyCorrection(laterWins, runner, ack), unavailable)
  assert.equal(laterWins[0].acknowledgementReceipt.runId, later.runId)
  const workerId = 'replacement-worker'
  const reassigned = { ...runner, assignment: { ...assignment, workerId }, activeRun: { ...activeRun, workerId } }
  for (const command of [runnerRead, ack]) {
    assert.throws(() => applyCorrection(restarted, { ...runner, activeRun: later },
      { ...command, commandId: 'later-command', runId: later.runId, fence: later.fence }), unavailable)
    assert.throws(() => applyCorrection(restarted, reassigned, command), unavailable)
  }
  assert.equal(restarted[0].releaseReceipt.commandId, release.commandId)
})

test('Runner scope and execution eligibility apply to both read and ack', () => {
  const { state } = released()
  for (const command of [runnerRead, ack]) {
    assert.throws(() => applyCorrection(queued().state, runner, command), unavailable)
    assert.throws(() => applyCorrection(state, { ...runner, assignment: undefined },
      { ...command, assignment }), unavailable)
    for (const change of [
      { actor: { ...runner.actor, id: review.authorId } }, { actor: { ...runner.actor, correctionGrant: false } },
      { assignment: undefined }, { activeRun: undefined },
      ...[{ hostId: 'other' }, { workerId: 'other' }, { taskId: 'other' }, { requestId: 'other' },
        { target: { ...target, baseSha: 'e'.repeat(40) } }, { releaseCommandId: 'other' },
        { executionAllowed: false }].map(fields => ({ assignment: { ...assignment, ...fields } })),
      ...[{ status: 'submitted' }, { status: 'expired' }, { assignmentId: 'other' }, { hostId: 'other' },
        { workerId: 'other' }, { taskId: 'other' }, { requestId: 'other' }, { recipientId: 'other' },
        { target: { ...target, reviewId: 'other' } }].map(fields => ({ activeRun: { ...activeRun, ...fields } })),
    ]) {
      assert.throws(() => applyCorrection(state, { ...runner, ...change }, command), unavailable)
    }
    for (const fields of [{ recipientId: 'other' }, { workerId: undefined }]) {
      assert.throws(() => applyCorrection(state, {
        ...runner, assignment: { ...assignment, ...fields }, activeRun: { ...activeRun, ...fields },
      }, command), unavailable)
    }
    for (const change of [{ fence: review.fence }, { fence: review.fence - 1 }, { runId: review.runId }]) {
      assert.throws(() => applyCorrection(state, { ...runner, activeRun: { ...activeRun, ...change } },
        { ...command, ...change }), unavailable)
    }
    assert.throws(() => applyCorrection(state, runner, { ...command, fence: 99 }), unavailable)
  }
  assert.equal(state[0].acknowledgementReceipt, null)
})

test('direct worker calls and Runner identity mismatches cannot read or acknowledge', () => {
  const { state } = released()
  const acknowledged = applyCorrection(state, runner, ack).state
  const otherRunner = 'other-runner'
  const denied = [
    ...[assignment.workerId, assignment.runnerId].map(id => ({ ...runner, ...context('worker', id) })),
    { ...runner, ...context('runner', otherRunner) },
    { ...runner, assignment: { ...assignment, runnerId: otherRunner } },
    { ...runner, activeRun: { ...activeRun, runnerId: otherRunner } },
    { ...runner, assignment: { ...assignment, runnerId: undefined } },
    { ...runner, activeRun: { ...activeRun, runnerId: undefined } },
  ]
  for (const snapshot of [state, acknowledged]) {
    const before = json(snapshot)
    for (const ctx of denied) {
      assert.throws(() => applyCorrection(snapshot, ctx, runnerRead), unavailable)
      assert.throws(() => applyCorrection(snapshot, ctx, ack), unavailable)
    }
    assert.deepEqual(snapshot, before)
  }
})

test('legacy snapshots, CI lifecycle and approval operations cannot advance human returns', () => {
  const pending = queued().state
  const handed = released().state
  const legacy = [{ request: { ...ref, review, feedback: queue.feedback }, receipt: null }]
  for (const [ctx, command] of [[human, queue], [human, override], [orchestrator, read],
    [runner, runnerRead], [runner, ack]]) {
    assert.throws(() => applyCorrection(legacy, ctx, command), unavailable)
  }
  for (const [state, ctx] of [[pending, human], [handed, runner]]) {
    const before = json(state)
    for (const operation of ['ciFailed', 'ciRerun', 'ciPassed', 'accept', 'merge']) {
      assert.throws(() => applyCorrection(state, ctx, { ...ref, operation, headSha: target.headSha }),
        /unsupported operation/)
    }
    assert.deepEqual(state, before)
  }
})
