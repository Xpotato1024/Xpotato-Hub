import { isDeepStrictEqual } from 'node:util'

const hasText = value => typeof value === 'string' && value.trim().length > 0
const sameReview = (left, right) =>
  left.reviewedRevision === right.reviewedRevision && left.headSha === right.headSha

function enqueue(state, actor, review, command, existing) {
  if (actor.kind !== 'human') throw new Error('human reviewer required')
  if (!sameReview(command, review)) throw new Error('stale review')
  const { requestId, taskId, feedback, findingId } = command
  if (!hasText(feedback) || (findingId !== undefined && !hasText(findingId))) {
    throw new Error('invalid feedback')
  }
  const request = {
    requestId, taskId, reviewerId: actor.id, review: structuredClone(review), feedback,
    ...(findingId === undefined ? {} : { findingId }),
  }
  if (existing && !isDeepStrictEqual(existing.request, request)) throw new Error('request ID conflict')
  if (!existing && state.some(entry => entry.request.taskId === taskId && sameReview(entry.request.review, review))) {
    throw new Error('review already queued')
  }
  return {
    state: existing ? state : [...state, { request, receipt: null }],
    result: { status: 'queued', taskId, requestId, replay: Boolean(existing) },
  }
}

// Synthetic JSON snapshots only. The harness supplies trusted context and owns
// persistence. Treat an absent activeRun as closed, expired, or unavailable.
export function applyCorrection(state, { actor, review, current, activeRun }, command) {
  const { operation, taskId, requestId, runId, fence } = command
  if (!['queue', 'read', 'ack'].includes(operation)) throw new Error('unsupported operation')
  if (!hasText(taskId) || taskId !== actor.taskId || taskId !== review.taskId) throw new Error('task mismatch')
  if (!hasText(requestId)) throw new Error('invalid request ID')
  const existing = state.find(entry => entry.request.requestId === requestId)
  if (existing && existing.request.taskId !== taskId) throw new Error('task mismatch')
  if (!sameReview(review, current) || (existing && !sameReview(existing.request.review, current))) {
    throw new Error('stale review')
  }
  if (operation === 'queue') return enqueue(state, actor, review, command, existing)

  if (actor.kind !== 'codex' || actor.id !== review.authorId || actor.correctionGrant !== true) {
    throw new Error('author scope mismatch')
  }
  if (!activeRun || activeRun.taskId !== taskId || activeRun.actorId !== actor.id ||
      !hasText(runId) || runId !== activeRun.runId || runId === review.runId ||
      !Number.isSafeInteger(fence) || fence !== activeRun.fence || fence <= review.fence) {
    throw new Error('run mismatch')
  }
  if (!existing) throw new Error('request unavailable')
  if (!isDeepStrictEqual(existing.request.review, review)) throw new Error('stale review')
  const receipt = { taskId, requestId, actorId: actor.id, runId, fence }
  if (existing.receipt && !isDeepStrictEqual(existing.receipt, receipt)) {
    throw new Error('request already acknowledged by another run')
  }
  if (operation === 'read') {
    return {
      state,
      result: {
        status: 'available',
        request: structuredClone(existing.request),
        receipt: structuredClone(existing.receipt),
      },
    }
  }
  return {
    state: existing.receipt
      ? state
      : state.map(entry => entry === existing ? { ...entry, receipt } : entry),
    result: { status: 'acknowledged', receipt: structuredClone(receipt), replay: Boolean(existing.receipt) },
  }
}
