import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { applyCorrection } from './correction-queue.mjs'

const review = {
  taskId: 'task-example',
  authorId: 'codex-example',
  runId: 'submitted-run',
  fence: 1,
  result: { id: 'result-example', summary: '合成の提出結果' },
  reviewedRevision: 7,
  headSha: 'a'.repeat(40),
}
const current = { reviewedRevision: review.reviewedRevision, headSha: review.headSha }
const reviewer = { kind: 'human', id: 'human-example', taskId: review.taskId }
const author = { kind: 'codex', id: review.authorId, taskId: review.taskId, correctionGrant: true }
const activeRun = { runId: 'correction-run', fence: 2, actorId: author.id, taskId: review.taskId }
const humanContext = { actor: reviewer, review, current }
const authorContext = { actor: author, review, current, activeRun }
const request = { taskId: review.taskId, requestId: 'return-example' }
const queue = { operation: 'queue', ...request, ...current, feedback: '確認結果を追記してください。', findingId: 'finding-1' }
const read = { operation: 'read', ...request, runId: activeRun.runId, fence: activeRun.fence }
const acknowledge = { ...read, operation: 'ack' }
const enqueue = () => applyCorrection([], humanContext, queue)

test('human queueing preserves the submitted review and creates no acknowledgement', () => {
  const { state, result } = enqueue()
  assert.deepEqual(result, { status: 'queued', ...request, replay: false })
  assert.deepEqual(state[0].request.review, review)
  assert.equal(state[0].request.feedback, queue.feedback)
  assert.equal(state[0].request.findingId, queue.findingId)
  assert.equal(state[0].receipt, null)
})

async function verifyRestart({ save, load }) {
  await save(enqueue().state)
  const queued = await load()
  assert.throws(() => applyCorrection(queued, { ...authorContext, activeRun: null }, read), /run mismatch/)
  const first = applyCorrection(queued, authorContext, read)
  assert.equal(first.result.status, 'available')
  assert.deepEqual(first.result.request, queued[0].request)
  first.result.request.feedback = '変更'
  first.result.request.review.result.summary = '変更'
  const reread = applyCorrection(queued, authorContext, read)
  assert.equal(reread.result.request.feedback, queue.feedback)
  assert.deepEqual(reread.result.request.review, review)
  assert.equal(reread.state[0].receipt, null)

  const accepted = applyCorrection(await load(), authorContext, acknowledge)
  const receipt = { ...request, actorId: author.id, runId: activeRun.runId, fence: activeRun.fence }
  assert.deepEqual(accepted.result, { status: 'acknowledged', receipt, replay: false })
  assert.deepEqual(accepted.state[0].request, queued[0].request)
  assert.equal(queued[0].receipt, null)

  await save(accepted.state)
  const restored = await load()
  assert.deepEqual(applyCorrection(restored, authorContext, acknowledge), {
    state: restored,
    result: { status: 'acknowledged', receipt, replay: true },
  })
  const newerRun = { ...activeRun, runId: 'another-run', fence: 3 }
  const newerContext = { ...authorContext, activeRun: newerRun }
  for (const command of [read, acknowledge]) {
    const newerCommand = { ...command, runId: newerRun.runId, fence: newerRun.fence }
    assert.throws(() => applyCorrection(restored, newerContext, newerCommand), /already acknowledged/)
  }
}

test('JSON restart preserves scoped read, acknowledgement, and replay', async () => {
  let serialized
  await verifyRestart({
    save: state => { serialized = JSON.stringify(state) },
    load: () => JSON.parse(serialized),
  })
})

test('file restart round-trips the queue and receipt through one temporary file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hub-correction-'))
  const file = join(root, 'queue.json')
  t.after(async () => {
    await rm(file, { force: true })
    await rmdir(root)
  })
  await verifyRestart({
    save: state => writeFile(file, JSON.stringify(state), 'utf8'),
    load: async () => JSON.parse(await readFile(file, 'utf8')),
  })
})

test('queue retries are idempotent and cannot replace feedback or reuse an ID', () => {
  const { state } = enqueue()
  assert.deepEqual(applyCorrection(state, humanContext, { ...queue }), {
    state,
    result: { status: 'queued', ...request, replay: true },
  })
  for (const change of [{ feedback: '変更' }, { findingId: 'finding-2' }]) {
    assert.throws(() => applyCorrection(state, humanContext, { ...queue, ...change }), /request ID conflict/)
  }
  assert.throws(() => applyCorrection(state, humanContext, { ...queue, requestId: 'another' }), /already queued/)
  assert.equal(state[0].request.feedback, queue.feedback)
})

test('delivery and acknowledgement require the trusted same task, author, grant and fresh run', () => {
  const { state } = enqueue()
  for (const command of [read, acknowledge]) {
    for (const change of [{ id: 'other-author' }, { correctionGrant: false }, { kind: 'read-only' }]) {
      const context = { ...authorContext, actor: { ...author, ...change } }
      assert.throws(() => applyCorrection(state, context, command), /author scope mismatch/)
    }
    const otherTask = { ...authorContext, actor: { ...author, taskId: 'other-task' } }
    assert.throws(() => applyCorrection(state, otherTask, command), /task mismatch/)
    assert.throws(() => applyCorrection(state, authorContext, { ...command, taskId: 'other-task' }), /task mismatch/)
    assert.throws(() => applyCorrection(state, authorContext, { ...command, fence: 99 }), /run mismatch/)
    for (const change of [{ actorId: 'other-author' }, { taskId: 'other-task' }, { fence: review.fence },
      { runId: review.runId }]) {
      const run = { ...activeRun, ...change }
      const context = { ...authorContext, activeRun: run }
      const requestRun = { ...command, runId: run.runId, fence: run.fence }
      assert.throws(() => applyCorrection(state, context, requestRun), /run mismatch/)
    }
  }
  assert.equal(state[0].receipt, null)
})

test('stale head or reviewed revision rejects queueing, delivery, and acknowledgement', () => {
  const { state } = enqueue()
  for (const change of [{ reviewedRevision: 8 }, { headSha: 'b'.repeat(40) }]) {
    assert.throws(() => applyCorrection([], humanContext, { ...queue, ...change }), /stale review/)
    for (const command of [queue, read, acknowledge]) {
      const context = command === queue ? humanContext : authorContext
      const staleContext = { ...context, current: { ...current, ...change } }
      assert.throws(() => applyCorrection(state, staleContext, command), /stale review/)
    }
  }
  assert.equal(state[0].receipt, null)
})

test('agent cannot queue, edit original review, or accept its own result', () => {
  const { state } = enqueue()
  const original = structuredClone(state)
  assert.throws(() => applyCorrection(state, authorContext, queue), /human reviewer required/)
  for (const operation of ['editReview', 'accept']) {
    assert.throws(() => applyCorrection(state, authorContext, { ...read, operation }), /unsupported operation/)
  }
  assert.deepEqual(state, original)
  assert.deepEqual(state[0].request.review, review)
})
