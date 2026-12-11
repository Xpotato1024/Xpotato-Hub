import { createHash } from 'node:crypto'

const locatorKeys = ['projectId', 'repositoryId', 'taskId']
const referenceKeys = [...locatorKeys, 'requestId']
const targetKeys = [...locatorKeys, 'prId', 'reviewId', 'reviewedRevision', 'headSha', 'baseSha']
const reviewKeys = [...targetKeys, 'authorId', 'runId', 'fence', 'resultId']
const roles = ['human', 'resident', 'orchestrator', 'runner']
const states = ['awaiting_intake', 'released', 'acknowledged']

const pick = (source, keys) => Object.fromEntries(keys.map(key => [key, source[key]]))
const matches = (left, right, keys) => Boolean(left && right && keys.every(key => left[key] === right[key]))
const isId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)
const hasText = value => typeof value === 'string' && value.trim().length > 0
const isVersion = value => Number.isSafeInteger(value) && value > 0
const isSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)

function unavailable() {
  throw new Error('request unavailable')
}

function validReview(review) {
  return review && [...locatorKeys, 'prId', 'reviewId', 'authorId', 'runId', 'resultId'].every(key => isId(review[key])) &&
    isVersion(review.reviewedRevision) && isSha(review.headSha) && isSha(review.baseSha) &&
    Number.isSafeInteger(review.fence) && review.fence >= 0
}

function validRoute(route) {
  return route && isVersion(route.version) && isId(route.recipientId) &&
    ((route.mode === 'mediated' && isId(route.residentId)) ||
      (route.mode === 'direct' && route.residentId === undefined))
}

function validReceipt(request, receipt, version) {
  return matches(request, receipt, referenceKeys) && isId(receipt.commandId) && receipt.version === version
}

function validEntry(entry) {
  if (entry?.schemaVersion !== 1 || !validRoute(entry.route) || !Array.isArray(entry.commands)) return false
  const stage = states.indexOf(entry.state)
  const { request, queueReceipt, releaseReceipt, acknowledgementReceipt } = entry
  if (stage < 0 || entry.version !== stage + 1 || !request || !validReview(request.review) ||
      !isId(request.requestId) || !matches(request, request.review, locatorKeys) ||
      !validReceipt(request, queueReceipt, queueReceipt?.version) ||
      ![1, 2].includes(queueReceipt.version) || queueReceipt.version > entry.version) return false
  if (stage === 0) return releaseReceipt === null && acknowledgementReceipt === null
  if (!validReceipt(request, releaseReceipt, 2) || !isId(releaseReceipt.actorId) ||
      releaseReceipt.recipientId !== entry.route.recipientId ||
      !['resident', 'human_direct'].includes(releaseReceipt.mode)) return false
  if (stage === 1) return acknowledgementReceipt === null
  return validReceipt(request, acknowledgementReceipt, 3) &&
    ['actorId', 'assignmentId', 'workerId', 'hostId', 'runId'].every(key => isId(acknowledgementReceipt[key])) &&
    isVersion(acknowledgementReceipt.fence)
}

function digestCommand(command) {
  const sorted = JSON.stringify(command, (_, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    }
    return value
  })
  return createHash('sha256').update(sorted).digest('hex')
}

function findReplay(state, existing, actor, command, review) {
  for (const entry of state) {
    const write = entry.commands.find(record => record.commandId === command.commandId)
    if (!write) continue
    if (!matches(entry.request.review, review, targetKeys)) unavailable()
    if (entry !== existing || write.actorId !== actor.id || write.role !== actor.role ||
        write.digest !== digestCommand(command)) {
      throw new Error('command ID conflict')
    }
    return true
  }
  return false
}

function recordWrite(entry, actor, command) {
  const write = {
    commandId: command.commandId, actorId: actor.id, role: actor.role, digest: digestCommand(command),
  }
  return { ...entry, commands: [...entry.commands, write] }
}

function receipt(entry, command, version) {
  return { ...pick(entry.request, referenceKeys), commandId: command.commandId, version }
}

function queueResult(entry) {
  const immediate = entry.queueReceipt.version === 2
  return {
    state: immediate ? 'released' : 'awaiting_intake',
    receipt: entry.queueReceipt,
    ...(immediate ? { releaseReceipt: entry.releaseReceipt } : {}),
  }
}

function response(state, result) {
  return { state, result: structuredClone(result) }
}

function markReleased(entry, actor, command, mode, note) {
  return {
    ...entry,
    state: 'released',
    version: 2,
    releaseReceipt: {
      ...receipt(entry, command, 2), mode, actorId: actor.id, recipientId: entry.route.recipientId,
    },
    addendum: note === undefined ? null : { text: note, actorId: actor.id, role: 'resident' },
  }
}

function enqueue(state, existing, { actor, review, routePolicy }, command) {
  if (!matches(command.target, review, targetKeys)) throw new Error('stale review')
  if (findReplay(state, existing, actor, command, review)) return response(state, queueResult(existing))
  if (existing || state.some(entry => matches(entry.request.review, review, targetKeys))) {
    throw new Error('review or request ID conflict')
  }
  const { feedback, findingId, releaseTo } = command
  if (!hasText(feedback) || (findingId !== undefined && !isId(findingId))) throw new Error('invalid feedback')
  if (!validRoute(routePolicy)) throw new Error('invalid route policy')
  const immediate = releaseTo !== undefined
  if (immediate && (routePolicy.mode !== 'direct' || releaseTo !== routePolicy.recipientId)) {
    throw new Error('invalid release')
  }
  const request = {
    ...pick(command, referenceKeys), reviewerId: actor.id, review: pick(review, reviewKeys), feedback,
    ...(findingId === undefined ? {} : { findingId }),
  }
  const route = pick(routePolicy, ['mode', 'version', 'recipientId'])
  if (route.mode === 'mediated') route.residentId = routePolicy.residentId
  const initial = {
    schemaVersion: 1, request, route, state: 'awaiting_intake', version: 1,
    queueReceipt: receipt({ request }, command, immediate ? 2 : 1),
    releaseReceipt: null, addendum: null, acknowledgementReceipt: null, commands: [],
  }
  const entry = recordWrite(immediate ? markReleased(initial, actor, command, 'human_direct') : initial, actor, command)
  return response([...state, entry], queueResult(entry))
}

function checkRunner(entry, { actor, assignment, activeRun, review }, command) {
  if (entry.state === 'awaiting_intake' || !assignment || !activeRun ||
      !matches(assignment, entry.request, referenceKeys) || !matches(assignment.target, review, targetKeys) ||
      assignment.releaseCommandId !== entry.releaseReceipt.commandId ||
      assignment.recipientId !== entry.releaseReceipt.recipientId ||
      actor.id !== assignment.runnerId || actor.id !== activeRun.runnerId ||
      assignment.executionAllowed !== true || !isId(assignment.id) ||
      !isId(assignment.workerId) || !isId(assignment.hostId) ||
      !matches(activeRun, entry.request, referenceKeys) || !matches(activeRun.target, review, targetKeys) ||
      !matches(activeRun, assignment, ['workerId', 'hostId', 'recipientId']) || activeRun.assignmentId !== assignment.id ||
      activeRun.status !== 'active' || !isId(command.runId) || command.runId !== activeRun.runId ||
      command.runId === review.runId || !isVersion(command.fence) || command.fence !== activeRun.fence ||
      command.fence <= review.fence) unavailable()
  const identity = {
    actorId: actor.id, assignmentId: assignment.id, workerId: assignment.workerId, hostId: assignment.hostId,
    runId: activeRun.runId, fence: activeRun.fence,
  }
  if (entry.acknowledgementReceipt &&
      !matches(entry.acknowledgementReceipt, identity, Object.keys(identity))) unavailable()
  return identity
}

function projectRead(entry, actor) {
  if (entry.state === 'awaiting_intake' && actor.role === 'orchestrator') {
    return { ...pick(entry.request, referenceKeys), state: entry.state }
  }
  return {
    state: entry.state, version: entry.version, request: entry.request, addendum: entry.addendum,
    releaseReceipt: entry.releaseReceipt, acknowledgementReceipt: entry.acknowledgementReceipt,
  }
}

function checkRole(actor, operation, entry) {
  if (operation === 'queue' && actor.role === 'human') return
  if (!entry) unavailable()
  const { route } = entry
  if (operation === 'release' || operation === 'read') {
    if (actor.role === 'human') return
    if (actor.role === 'resident' && route.mode === 'mediated' && actor.id === route.residentId &&
        (operation === 'release' || entry.state === 'awaiting_intake')) return
  }
  if (operation === 'read' && actor.role === 'orchestrator' && actor.id === route.recipientId) return
  if ((operation === 'read' || operation === 'ack') && actor.role === 'runner') return
  unavailable()
}

function releaseEntry(entry, actor, command) {
  const { mode, recipientId, note } = command
  const validChoice = actor.role === 'human'
    ? mode === 'human_direct' && note === undefined
    : mode === 'resident' && (note === undefined || hasText(note))
  if (!validChoice || recipientId !== entry.route.recipientId) throw new Error('invalid release')
  return markReleased(entry, actor, command, mode, note)
}

function writeReceiptResult(entry, operation) {
  return operation === 'release'
    ? { state: 'released', receipt: entry.releaseReceipt }
    : { state: 'acknowledged', receipt: entry.acknowledgementReceipt }
}

// Pure fixture transition. The caller owns the private JSON state and serializes writes.
// Only result is an operation-specific projection. State contains unreleased material.
export function applyCorrection(state, context, command) {
  const { actor, review, current } = context
  const { operation, requestId } = command
  if (!['queue', 'read', 'release', 'ack'].includes(operation)) throw new Error('unsupported operation')
  if (!validReview(review) || !matches(review, current, targetKeys) || !isId(requestId) ||
      !actor || !isId(actor.id) || !roles.includes(actor.role) || actor.correctionGrant !== true ||
      !matches(actor.scope, review, targetKeys) || !matches(command, review, locatorKeys) ||
      !Array.isArray(state) || !state.every(validEntry)) unavailable()

  const existing = state.find(entry => entry.request.requestId === requestId)
  if (existing && (!matches(existing.request, command, referenceKeys) ||
      !matches(existing.request.review, review, reviewKeys))) unavailable()
  checkRole(actor, operation, existing)
  const runnerIdentity = actor.role === 'runner' ? checkRunner(existing, context, command) : null

  if (operation === 'read') return response(state, projectRead(existing, actor))
  if (!isId(command.commandId)) throw new Error('invalid command ID')
  if (operation === 'queue') return enqueue(state, existing, context, command)

  if (findReplay(state, existing, actor, command, review)) {
    return response(state, writeReceiptResult(existing, operation))
  }
  const expectedState = operation === 'release' ? 'awaiting_intake' : 'released'
  if (existing.state !== expectedState || existing.version !== command.expectedVersion) {
    throw new Error('request version conflict')
  }
  const next = operation === 'release'
    ? releaseEntry(existing, actor, command)
    : {
        ...existing, state: 'acknowledged', version: 3,
        acknowledgementReceipt: { ...receipt(existing, command, 3), ...runnerIdentity },
      }
  const updated = recordWrite(next, actor, command)
  return response(state.map(entry => entry === existing ? updated : entry), writeReceiptResult(updated, operation))
}
