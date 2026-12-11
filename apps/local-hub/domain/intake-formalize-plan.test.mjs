import assert from 'node:assert/strict'
import test from 'node:test'
import { createIntakeFormalizePlanner } from './intake-formalize-plan.mjs'

function scenario(state = 'absent') {
  const receipt = {
    ledgerId: 'local-ledger',
    restoreEpoch: 'epoch-1',
    frozenRevision: 4,
    projectionDigest: 'public-digest',
    taskId: 'task-123',
    commandId: 'command-456',
  }
  const target = { state: 'resolved', ledgerId: receipt.ledgerId, restoreEpoch: receipt.restoreEpoch }
  const options = {
    frozen: {
      revision: receipt.frozenRevision,
      projectionDigest: receipt.projectionDigest,
      taskId: receipt.taskId,
      commandId: receipt.commandId,
      intakeText: 'private text',
      intakeHash: 'private hash',
      sourceLocator: 'private locator',
      candidateId: 'raw candidate ID',
    },
    target,
    reservation: {
      state,
      ledgerId: receipt.ledgerId,
      restoreEpoch: receipt.restoreEpoch,
      binding: state === 'pending' ? receipt : null,
    },
    ledger: {
      ledgerId: receipt.ledgerId,
      restoreEpoch: receipt.restoreEpoch,
      revision: 9,
      task: null,
      receipt: null,
    },
    fence: { ...target, state: 'healthy' },
    expectedLedgerRevision: 9,
  }
  const tokens = new Map()
  let checks = 0
  const plan = createIntakeFormalizePlanner({
    verifyLocalConfirmation(proof, binding) {
      checks++
      const confirmed = tokens.get(proof)
      return confirmed !== undefined &&
        Object.keys(binding).every(key => binding[key] === confirmed[key])
    },
  })
  const proof = Symbol('local confirmation')
  tokens.set(proof, { ...receipt, expectedLedgerRevision: 9 })
  return { options, plan, proof, receipt, tokens, checks: () => checks }
}

test('fresh exact confirmation yields a CAS plan with only the receipt fields', () => {
  for (const state of ['absent', 'pending']) {
    const { options, plan, proof, receipt } = scenario(state)
    const decision = plan({ ...options, proof })
    assert.deepEqual(decision, {
      kind: 'eligible',
      expectedReservationState: state,
      expectedLedgerRevision: 9,
      receipt,
    })
    assert.ok(Object.isFrozen(decision.receipt))
  }
})

test('interrupted pending reservation requires fresh local confirmation', () => {
  const { options, plan } = scenario('pending')
  assert.deepEqual(plan(options), { kind: 'refuse', reason: 'local-confirmation-required' })
})

test('exact retry after a ledger commit yields only read-only replay', () => {
  const { options, plan, proof, receipt, checks } = scenario('pending')
  const first = plan({ ...options, proof })
  const after = {
    ...options,
    ledger: {
      ...options.ledger,
      revision: 10,
      task: { taskId: receipt.taskId, commandId: receipt.commandId, projectionDigest: receipt.projectionDigest },
      receipt: first.receipt,
    },
  }
  assert.deepEqual(plan(after), { kind: 'replay' })
  assert.equal(checks(), 1)
  assert.equal(plan({ ...after, reservation: { ...options.reservation, state: 'absent', binding: null } }).kind, 'refuse')
  assert.equal(plan({ ...after, ledger: { ...after.ledger, task: null } }).kind, 'refuse')
  assert.equal(plan({ ...after, ledger: { ...after.ledger, receipt: { ...receipt, commandId: 'other' } } }).kind, 'refuse')
})

test('only live opaque proof bound to the exact request is accepted', () => {
  const { options, plan, proof, receipt, tokens, checks } = scenario()
  for (const spoof of [true, { ...receipt, expectedLedgerRevision: 9 }, Symbol('local confirmation')]) {
    assert.equal(plan({ ...options, proof: spoof }).kind, 'refuse')
  }
  assert.equal(checks(), 1)
  assert.equal(plan({ ...options, proof, frozen: { ...options.frozen, revision: 5 } }).kind, 'refuse')
  assert.equal(plan({ ...options, proof, ledger: { ...options.ledger, revision: 10 }, expectedLedgerRevision: 10 }).kind, 'refuse')
  const ledgerId = 'other-ledger'
  assert.equal(plan({
    ...options, proof,
    target: { ...options.target, ledgerId },
    reservation: { ...options.reservation, ledgerId },
    ledger: { ...options.ledger, ledgerId },
    fence: { ...options.fence, ledgerId },
  }).kind, 'refuse')
  tokens.delete(proof)
  assert.equal(plan({ ...options, proof }).kind, 'refuse')
})

test('refuses desynchronization, ambiguous targets, and stale ledger views', () => {
  const { options, plan, proof, receipt } = scenario('pending')
  const cases = [
    ['ambiguous target', { target: { ...options.target, state: 'ambiguous' } }],
    ['unknown fence', { fence: { ...options.fence, state: 'unknown' } }],
    ['missing fence', { fence: undefined }],
    ['restored sidecar', { reservation: { ...options.reservation, restoreEpoch: 'old' } }],
    ['restored ledger', { ledger: { ...options.ledger, restoreEpoch: 'old' } }],
    ['wrong ledger', { ledger: { ...options.ledger, ledgerId: 'other' } }],
    ['wrong frozen version', { frozen: { ...options.frozen, revision: 5 } }],
    ['wrong task ID', { frozen: { ...options.frozen, taskId: 'other' } }],
    ['wrong command ID', { frozen: { ...options.frozen, commandId: 'other' } }],
    ['wrong projection digest', { frozen: { ...options.frozen, projectionDigest: 'other' } }],
    ['stale expected revision', { expectedLedgerRevision: 8 }],
    ['missing expected revision', { expectedLedgerRevision: undefined }],
    ['unbound task', { ledger: { ...options.ledger, task: { taskId: receipt.taskId } } }],
    ['missing task lookup', { ledger: { ...options.ledger, task: undefined } }],
    ['missing receipt lookup', { ledger: { ...options.ledger, receipt: undefined } }],
  ]
  for (const [name, change] of cases) {
    assert.equal(plan({ ...options, ...change, proof }).kind, 'refuse', name)
  }
})

// A storage integration test should synchronize two writers after planning,
// submit both plans, then verify one atomic task/receipt commit and a replay
// after the losing writer rereads. This unit test checks the CAS inputs only.
test('plans for the same snapshot carry the same ledger CAS preconditions', () => {
  const { options, plan, proof } = scenario('pending')
  const contenders = [plan({ ...options, proof }), plan({ ...options, proof })]
  assert.deepEqual(contenders[0], contenders[1])
  assert.equal(contenders[0].kind, 'eligible')
  assert.equal(contenders[0].expectedLedgerRevision, 9)
})

test('a prior committed reservation never creates a task again when its receipt is missing', () => {
  const { options, plan, proof, receipt } = scenario('pending')
  const reservation = { ...options.reservation, state: 'committed' }
  assert.deepEqual(plan({ ...options, reservation, proof }),
    { kind: 'refuse', reason: 'committed-receipt-missing' })
  const task = { taskId: receipt.taskId, commandId: receipt.commandId, projectionDigest: receipt.projectionDigest }
  assert.deepEqual(plan({ ...options, reservation, ledger: { ...options.ledger, task, receipt } }), { kind: 'replay' })
})
