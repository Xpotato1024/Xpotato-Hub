const eligiblePlans = new WeakSet();
export const isLocalIntakePlan = value => eligiblePlans.has(value);

/**
 * The local boundary resolves a unique ledger and supplies checked snapshots.
 * An independent restore authority must verify the fence for both stores.
 * `reservation.binding` is null when absent and holds the receipt fields when
 * pending. The boundary allocates stable random task and command IDs before
 * planning. `ledger.task` and `ledger.receipt` are explicit nulls on lookup
 * misses. The task lookup checks immutable creation evidence, not mutable title or status.
 *
 * Configure a synchronous, in-memory verifier at the trusted local boundary.
 * It recognizes opaque symbols issued after local operator confirmation and
 * checks their exact binding and freshness. Manual creation issues no proof.
 * Use named options assembled immediately before planning.
 */
export function createIntakeFormalizePlanner({ verifyLocalConfirmation }) {
  if (typeof verifyLocalConfirmation !== 'function') {
    throw new TypeError('A trusted local confirmation verifier is required')
  }

  return function planIntakeFormalization({
    frozen, target, reservation, ledger, fence, expectedLedgerRevision, proof,
  } = {}) {
    const binding = {
      ledgerId: target?.ledgerId,
      restoreEpoch: target?.restoreEpoch,
      frozenRevision: frozen?.revision,
      projectionDigest: frozen?.projectionDigest,
      taskId: frozen?.taskId,
      commandId: frozen?.commandId,
    }
    const { ledgerId, restoreEpoch, frozenRevision, projectionDigest, taskId, commandId } = binding
    if (target?.state !== 'resolved' ||
        ![ledgerId, restoreEpoch, projectionDigest, taskId, commandId].every(hasText) ||
        !isRevision(frozenRevision)) {
      return refuse('invalid-target-or-version')
    }

    if (fence?.state !== 'healthy' ||
        ![fence, reservation, ledger].every(snapshot =>
          snapshot?.ledgerId === ledgerId && snapshot?.restoreEpoch === restoreEpoch) ||
        !isRevision(ledger.revision)) {
      return refuse('restore-fence-or-snapshot-mismatch')
    }

    const bound = ['pending', 'committed'].includes(reservation.state)
    if (bound ? !matchesReceipt(reservation.binding, binding) :
      reservation.state !== 'absent' || reservation.binding !== null) {
      return refuse('reservation-mismatch')
    }

    if (ledger.receipt !== null) {
      if (!bound || !matchesReceipt(ledger.receipt, binding) ||
          ledger.task?.taskId !== taskId || ledger.task?.commandId !== commandId ||
          ledger.task?.projectionDigest !== projectionDigest) {
        return refuse('receipt-task-or-reservation-mismatch')
      }
      return { kind: 'replay' }
    }
    if (reservation.state === 'committed') return refuse('committed-receipt-missing')
    if (ledger.task !== null) return refuse('unbound-task')
    if (ledger.revision !== expectedLedgerRevision) return refuse('ledger-revision-mismatch')

    const confirmationBinding = Object.freeze({ ...binding, expectedLedgerRevision })
    if (typeof proof !== 'symbol' || !isConfirmed(verifyLocalConfirmation, proof, confirmationBinding)) {
      return refuse('local-confirmation-required')
    }

    // Internal plan only. Compare-and-set the sidecar against the expected
    // state and retain the exact reservation before attempting the ledger CAS.
    // Recheck the fence and authorization at the write boundary. The ledger
    // CAS checks the revision and both lookup misses, then adds the task and
    // this exact immutable receipt in the same canonical JSON transaction.
    const plan = Object.freeze({
      kind: 'eligible',
      expectedReservationState: reservation.state,
      expectedLedgerRevision,
      receipt: Object.freeze(binding),
    })
    eligiblePlans.add(plan);
    return plan;
  }
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isRevision(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function matchesReceipt(receipt, binding) {
  const keys = Object.keys(binding)
  return receipt != null && Object.keys(receipt).length === keys.length &&
    keys.every(key => Object.hasOwn(receipt, key) && receipt[key] === binding[key])
}

function isConfirmed(verify, proof, binding) {
  try {
    return verify(proof, binding) === true
  } catch {
    return false
  }
}

function refuse(reason) {
  return { kind: 'refuse', reason }
}
