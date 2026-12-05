export const SHADOW_SCOPE = 'hub-review-permit:shadow'
export const PERMIT_TTL_MS = 60_000

const targetFields = ['repositoryId', 'pullRequestId']
const revisionFields = ['baseRef', 'baseSha', 'headSha']
const bindingFields = [...targetFields, ...revisionFields, 'policyId', 'evidenceId', 'dependenciesId']

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function isSha(value) {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value)
}

function hasTarget(value) {
  return targetFields.every(field => isId(value?.[field]))
}

function hasBinding(value) {
  return bindingFields.every(field => isId(value?.[field])) &&
    isSha(value.baseSha) && isSha(value.headSha)
}

function sameFields(left, right, fields) {
  return fields.every(field => left[field] === right[field])
}

function pick(value, fields) {
  return Object.fromEntries(fields.map(field => [field, value[field]]))
}

function deny(reason) {
  return { result: { kind: 'deny', reason } }
}

function indexExact(rows, ids, key) {
  if (!Array.isArray(rows) || !Array.isArray(ids) || rows.length !== ids.length) return null
  if (!ids.every(isId)) return null
  const remaining = new Set(ids)
  if (remaining.size !== ids.length) return null
  const index = new Map()
  for (const row of rows) {
    const id = row?.[key]
    if (!remaining.delete(id)) return null
    index.set(id, row)
  }
  return index
}

function hasTestedMerge(evidence, expected) {
  return evidence?.kind === 'tested-merge' && evidence.verified === true &&
    evidence.repositoryId === expected.repositoryId && evidence.baseSha === expected.baseSha &&
    evidence.headSha === expected.headSha && isSha(evidence.testedSha) &&
    evidence.testedSha !== expected.headSha && evidence.testedSha !== expected.baseSha
}

function ciFailure(snapshot, expected) {
  const { ciScope, requiredChecks } = snapshot.policy ?? {}
  if (ciScope?.verified !== true || ciScope.baseSha !== expected.baseSha ||
      !Array.isArray(requiredChecks)) return 'unknown-ci'

  if (ciScope.kind === 'verified-none') {
    const ciLists = [requiredChecks, snapshot.checks, snapshot.ciTypeProofs]
    return ciLists.every(list => Array.isArray(list) && list.length === 0) ? null : 'unknown-ci'
  }

  if (ciScope.kind !== 'verified-required' || requiredChecks.length === 0 ||
      !requiredChecks.every(check => isId(check?.id) && isId(check.ciType))) return 'unknown-ci'

  const ciTypes = [...new Set(requiredChecks.map(check => check.ciType))]
  const proofs = indexExact(snapshot.ciTypeProofs, ciTypes, 'ciType')
  if (!proofs || [...proofs.values()].some(proof =>
    proof.kind !== 'checked-in-ci-type' || proof.verified !== true ||
    proof.baseSha !== expected.baseSha || !isId(proof.path)
  )) return 'unknown-ci'

  const checks = indexExact(snapshot.checks, requiredChecks.map(check => check.id), 'id')
  if (!checks || requiredChecks.some(({ id, ciType }) => {
    const check = checks.get(id)
    return check.ciType !== ciType || check.headSha !== expected.headSha ||
      check.verified !== true || check.conclusion !== 'success' ||
      !hasTestedMerge(check.testedEvidence, expected)
  })) return 'unverified-checks'

  return null
}

function evidenceFailure(snapshot, expected, ownerId) {
  if (!hasBinding(snapshot?.binding) || !isId(snapshot.ownerId)) return 'unknown-evidence'
  if (snapshot.ownerId !== ownerId || !sameFields(snapshot.binding, expected, targetFields)) {
    return 'wrong-scope'
  }
  if (!sameFields(snapshot.binding, expected, revisionFields)) return 'stale-revision'
  if (snapshot.binding.policyId !== expected.policyId) return 'changed-policy'
  if (snapshot.binding.dependenciesId !== expected.dependenciesId) return 'changed-dependencies'
  if (snapshot.binding.evidenceId !== expected.evidenceId) return 'changed-evidence'

  const reason = ciFailure(snapshot, expected)
  if (reason) return reason

  const { requiredApprovalIds, requiredDependencyIds } = snapshot.policy ?? {}
  const approvals = indexExact(snapshot.approvals, requiredApprovalIds, 'id')
  if (!approvals || approvals.size === 0 || [...approvals.values()].some(approval =>
    approval.decision !== 'approve' || approval.actionable !== true ||
    approval.verified !== true || approval.headSha !== expected.headSha
  )) return 'non-actionable-approvals'

  const dependencies = indexExact(snapshot.dependencies, requiredDependencyIds, 'id')
  if (!dependencies || [...dependencies.values()].some(dependency =>
    dependency.verified !== true || dependency.state !== 'clear'
  )) return 'blocked-dependency'

  return null
}

function authorized(principal, target) {
  return hasTarget(target) && hasTarget(principal) && isId(principal.ownerId) &&
    principal.scope === SHADOW_SCOPE && sameFields(principal, target, targetFields)
}

function validClock(nowMs) {
  return Number.isSafeInteger(nowMs) && nowMs >= 0 && nowMs <= Number.MAX_SAFE_INTEGER - PERMIT_TTL_MS
}

async function transact(repository, target, decisionId, transition) {
  try {
    return await repository.transact({ target: pick(target, targetFields), decisionId }, transition)
  } catch {
    return deny('repository-unavailable').result
  }
}

export async function recordApproval(repository, principal, decision) {
  if (!authorized(principal, decision?.binding)) return deny('wrong-scope').result
  if (decision.kind !== 'human-approval' || !isId(decision.id) || !hasBinding(decision.binding)) {
    return deny('invalid-approval').result
  }

  const decisionId = decision.id
  const binding = pick(decision.binding, bindingFields)
  const ownerId = principal.ownerId
  return transact(repository, binding, decisionId, ({ nowMs, snapshot, permit }) => {
    if (permit != null) return deny('replay')
    if (!validClock(nowMs)) return deny('unknown-clock')
    const reason = evidenceFailure(snapshot, binding, ownerId)
    if (reason) return deny(reason)

    const expiresAtMs = nowMs + PERMIT_TTL_MS
    return {
      result: { kind: 'approval-recorded', decisionId, expiresAtMs },
      write: { ownerId, binding, issuedAtMs: nowMs, expiresAtMs, consumedAtMs: null },
    }
  })
}

export async function evaluateShadow(repository, principal, request) {
  if (!authorized(principal, request?.target)) return deny('wrong-scope').result
  if (!isId(request.decisionId)) return deny('invalid-request').result

  const decisionId = request.decisionId
  const target = pick(request.target, targetFields)
  const ownerId = principal.ownerId
  return transact(repository, target, decisionId, ({ nowMs, snapshot, permit }) => {
    if (permit == null) return deny('unknown-permit')
    if (!hasBinding(permit.binding) || permit.ownerId !== ownerId ||
        !sameFields(permit.binding, target, targetFields)) return deny('wrong-scope')
    if (permit.consumedAtMs !== null) return deny('replay')
    if (!validClock(nowMs) || !validClock(permit.issuedAtMs) || nowMs < permit.issuedAtMs ||
        permit.expiresAtMs !== permit.issuedAtMs + PERMIT_TTL_MS) return deny('unknown-clock')
    if (nowMs >= permit.expiresAtMs) return deny('expired')

    const reason = evidenceFailure(snapshot, permit.binding, ownerId)
    if (reason) return deny(reason)

    return {
      result: {
        kind: 'would-allow',
        decisionId,
        binding: pick(permit.binding, bindingFields),
        evaluatedAtMs: nowMs,
      },
      write: { ...permit, consumedAtMs: nowMs },
    }
  })
}
