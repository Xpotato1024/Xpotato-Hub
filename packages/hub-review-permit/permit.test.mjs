import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateShadow, PERMIT_TTL_MS, recordApproval, SHADOW_SCOPE } from './permit.mjs'

function fixture() {
  const target = { repositoryId: 'repo-7', pullRequestId: 'pr-42' }
  const principal = { ...target, ownerId: 'owner-4', scope: SHADOW_SCOPE }
  const binding = {
    ...target, baseRef: 'refs/heads/main', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    policyId: 'policy-v3', evidenceId: 'evidence-1', dependenciesId: 'dependencies-1',
  }
  const snapshot = {
    ownerId: principal.ownerId,
    binding: { ...binding },
    policy: {
      ciScope: { kind: 'verified-required', baseSha: binding.baseSha, verified: true },
      requiredChecks: [{ id: 'build', ciType: 'workflow' }, { id: 'test', ciType: 'workflow' }],
      requiredApprovalIds: ['code-review'],
      requiredDependencyIds: ['upstream'],
    },
    ciTypeProofs: [{
      kind: 'checked-in-ci-type', ciType: 'workflow', path: '.ci/workflow.yml',
      baseSha: binding.baseSha, verified: true,
    }],
    checks: ['build', 'test'].map(id => ({
      id, ciType: 'workflow', headSha: binding.headSha, verified: true, conclusion: 'success',
      testedEvidence: {
        kind: 'tested-merge', repositoryId: binding.repositoryId, baseSha: binding.baseSha,
        headSha: binding.headSha, testedSha: 'd'.repeat(40), verified: true,
      },
    })),
    approvals: [{
      id: 'code-review', headSha: binding.headSha, decision: 'approve', actionable: true, verified: true,
    }],
    dependencies: [{ id: 'upstream', verified: true, state: 'clear' }],
  }
  const state = { nowMs: 1_000, snapshot, calls: 0 }
  const permits = new Map()
  const repository = {
    async transact({ target: requestedTarget, decisionId }, transition) {
      state.calls++
      const current = requestedTarget.repositoryId === target.repositoryId &&
        requestedTarget.pullRequestId === target.pullRequestId ? state.snapshot : undefined
      const { result, write } = transition({
        nowMs: state.nowMs, snapshot: current, permit: permits.get(decisionId),
      })
      if (write) permits.set(decisionId, write)
      return result
    },
  }
  const decision = { kind: 'human-approval', id: 'decision-1', binding }
  const request = { target, decisionId: decision.id }
  return { repository, state, principal, decision, request, approve: () => recordApproval(repository, principal, decision),
    evaluate: () => evaluateShadow(repository, principal, request) }
}

function denied(reason) {
  return { kind: 'deny', reason }
}

test('explicit human approval records a permit and one evaluation returns a shadow receipt', async () => {
  const f = fixture()
  assert.deepEqual(await f.evaluate(), denied('unknown-permit'))
  assert.deepEqual(await recordApproval(f.repository, f.principal, { ...f.decision, kind: 'would-allow' }),
    denied('invalid-approval'))
  assert.deepEqual(await f.approve(), {
    kind: 'approval-recorded', decisionId: f.decision.id, expiresAtMs: f.state.nowMs + PERMIT_TTL_MS,
  })
  const results = await Promise.all([f.evaluate(), f.evaluate()])
  assert.deepEqual(results.filter(result => result.kind === 'would-allow'), [{
    kind: 'would-allow', decisionId: f.decision.id, binding: f.decision.binding, evaluatedAtMs: f.state.nowMs,
  }])
  assert.deepEqual(results.filter(result => result.kind === 'deny'), [denied('replay')])
  assert.deepEqual(await f.approve(), denied('replay'))
})

test('expiry is exclusive and replaying an expired approval cannot renew it', async () => {
  const f = fixture()
  const approval = await f.approve()
  f.state.nowMs = approval.expiresAtMs
  assert.deepEqual(await f.evaluate(), denied('expired'))
  assert.deepEqual(await f.approve(), denied('replay'))

  const beforeExpiry = fixture()
  const secondApproval = await beforeExpiry.approve()
  beforeExpiry.state.nowMs = secondApproval.expiresAtMs - 1
  assert.equal((await beforeExpiry.evaluate()).kind, 'would-allow')
})

test('the authenticated owner and exact PR scope apply on both paths', async () => {
  const f = fixture()
  const wrongScope = { ...f.principal, scope: 'other' }
  assert.deepEqual(await recordApproval(f.repository, wrongScope, f.decision), denied('wrong-scope'))
  assert.deepEqual(await evaluateShadow(f.repository, { ...f.principal, pullRequestId: 'pr-99' }, f.request),
    denied('wrong-scope'))
  assert.equal(f.state.calls, 0)
  const wrongOwner = { ...f.principal, ownerId: 'other-owner' }
  assert.deepEqual(await recordApproval(f.repository, wrongOwner, f.decision), denied('wrong-scope'))
  assert.equal((await f.approve()).kind, 'approval-recorded')
  assert.deepEqual(await evaluateShadow(f.repository, wrongOwner, f.request), denied('wrong-scope'))
  const otherTarget = { ...f.request.target, repositoryId: 'repo-8' }
  assert.deepEqual(await evaluateShadow(f.repository, { ...f.principal, ...otherTarget },
    { ...f.request, target: otherTarget }), denied('wrong-scope'))
  assert.equal((await f.evaluate()).kind, 'would-allow')
})

function noRequiredCi(snapshot) {
  snapshot.policy.ciScope = { kind: 'verified-none', baseSha: snapshot.binding.baseSha, verified: true }
  snapshot.policy.requiredChecks = []
  snapshot.checks = []
  snapshot.ciTypeProofs = []
}

test('verified absence of required CI allows recording and evaluation', async () => {
  const f = fixture()
  noRequiredCi(f.state.snapshot)
  assert.equal((await f.approve()).kind, 'approval-recorded')
  assert.equal((await f.evaluate()).kind, 'would-allow')
})

test('an unchanged head needs fresh tested merge evidence when its base advances', async () => {
  const f = fixture()
  assert.equal((await f.approve()).kind, 'approval-recorded')

  const snapshot = f.state.snapshot
  const newBaseSha = 'c'.repeat(40)
  snapshot.binding.baseSha = newBaseSha
  snapshot.policy.ciScope.baseSha = newBaseSha
  snapshot.ciTypeProofs[0].baseSha = newBaseSha
  assert.deepEqual(await f.evaluate(), denied('stale-revision'))

  const newDecision = { ...f.decision, id: 'decision-2', binding: { ...snapshot.binding } }
  assert.deepEqual(await recordApproval(f.repository, f.principal, newDecision), denied('unverified-checks'))
  const newRequest = { ...f.request, decisionId: newDecision.id }
  assert.deepEqual(await evaluateShadow(f.repository, f.principal, newRequest), denied('unknown-permit'))

  for (const check of snapshot.checks) {
    check.testedEvidence = { ...check.testedEvidence, baseSha: newBaseSha, testedSha: 'e'.repeat(40) }
  }
  assert.equal((await recordApproval(f.repository, f.principal, newDecision)).kind, 'approval-recorded')
  assert.equal((await evaluateShadow(f.repository, f.principal, newRequest)).kind, 'would-allow')
})

const denials = [
  ['missing CI policy verification', snapshot => { delete snapshot.policy.ciScope }, 'unknown-ci'],
  ['unknown CI policy kind', snapshot => { snapshot.policy.ciScope.kind = 'unknown' }, 'unknown-ci'],
  ['unverified CI policy', snapshot => { snapshot.policy.ciScope.verified = false }, 'unknown-ci'],
  ['CI policy for a different base', snapshot => { snapshot.policy.ciScope.baseSha = 'c'.repeat(40) }, 'unknown-ci'],
  ['empty CI evidence without verified policy', snapshot => {
    noRequiredCi(snapshot)
    delete snapshot.policy.ciScope
  }, 'unknown-ci'],
  ['verified-required without required checks', snapshot => {
    noRequiredCi(snapshot)
    snapshot.policy.ciScope.kind = 'verified-required'
  }, 'unknown-ci'],
  ['verified-none for a different base', snapshot => {
    noRequiredCi(snapshot)
    snapshot.policy.ciScope.baseSha = 'c'.repeat(40)
  }, 'unknown-ci'],
  ['verified-none with required checks', snapshot => {
    const { requiredChecks } = snapshot.policy
    noRequiredCi(snapshot)
    snapshot.policy.requiredChecks = requiredChecks
  }, 'unknown-ci'],
  ['verified-none with runtime checks', snapshot => {
    const { checks } = snapshot
    noRequiredCi(snapshot)
    snapshot.checks = checks
  }, 'unknown-ci'],
  ['verified-none with checked-in CI proofs', snapshot => {
    const { ciTypeProofs } = snapshot
    noRequiredCi(snapshot)
    snapshot.ciTypeProofs = ciTypeProofs
  }, 'unknown-ci'],
  ['verified-none without explicit required checks', snapshot => {
    noRequiredCi(snapshot)
    delete snapshot.policy.requiredChecks
  }, 'unknown-ci'],
  ['verified-none without explicit runtime checks', snapshot => {
    noRequiredCi(snapshot)
    delete snapshot.checks
  }, 'unknown-ci'],
  ['verified-none without explicit checked-in CI proofs', snapshot => {
    noRequiredCi(snapshot)
    delete snapshot.ciTypeProofs
  }, 'unknown-ci'],
  ['moved head', snapshot => { snapshot.binding.headSha = 'c'.repeat(40) }, 'stale-revision'],
  ['moved base', snapshot => { snapshot.binding.baseSha = 'c'.repeat(40) }, 'stale-revision'],
  ['different base ref', snapshot => { snapshot.binding.baseRef = 'refs/heads/next' }, 'stale-revision'],
  ['changed policy', snapshot => { snapshot.binding.policyId = 'policy-v4' }, 'changed-policy'],
  ['changed evidence', snapshot => { snapshot.binding.evidenceId = 'evidence-2' }, 'changed-evidence'],
  ['changed dependency identity', snapshot => { snapshot.binding.dependenciesId = 'dependencies-2' }, 'changed-dependencies'],
  ['unknown CI type', snapshot => { snapshot.policy.requiredChecks[0].ciType = 'unknown' }, 'unknown-ci'],
  ['unverified checked-in proof', snapshot => { snapshot.ciTypeProofs[0].verified = false }, 'unknown-ci'],
  ['proof from the PR head', snapshot => { snapshot.ciTypeProofs[0].baseSha = snapshot.binding.headSha }, 'unknown-ci'],
  ['missing runtime check', snapshot => { snapshot.checks.pop() }, 'unverified-checks'],
  ['duplicate runtime check', snapshot => { snapshot.checks[1] = snapshot.checks[0] }, 'unverified-checks'],
  ['extra runtime check', snapshot => { snapshot.checks.push({ ...snapshot.checks[0], id: 'extra' }) }, 'unverified-checks'],
  ['unverified runtime check', snapshot => { snapshot.checks[0].verified = false }, 'unverified-checks'],
  ['failed runtime check', snapshot => { snapshot.checks[0].conclusion = 'failure' }, 'unverified-checks'],
  ['wrong check revision', snapshot => { snapshot.checks[0].headSha = snapshot.binding.baseSha }, 'unverified-checks'],
  ['head-attributed run without tested merge evidence', snapshot => {
    delete snapshot.checks[0].testedEvidence
  }, 'unverified-checks'],
  ['wrong tested evidence kind', snapshot => {
    snapshot.checks[0].testedEvidence.kind = 'tested-head'
  }, 'unverified-checks'],
  ['unverified tested merge evidence', snapshot => {
    snapshot.checks[0].testedEvidence.verified = false
  }, 'unverified-checks'],
  ['tested merge from another repository', snapshot => {
    snapshot.checks[0].testedEvidence.repositoryId = 'repo-8'
  }, 'unverified-checks'],
  ['tested merge from an earlier base', snapshot => {
    snapshot.checks[0].testedEvidence.baseSha = 'c'.repeat(40)
  }, 'unverified-checks'],
  ['tested merge from a different head', snapshot => {
    snapshot.checks[0].testedEvidence.headSha = 'c'.repeat(40)
  }, 'unverified-checks'],
  ['abbreviated tested SHA', snapshot => {
    snapshot.checks[0].testedEvidence.testedSha = 'd'.repeat(39)
  }, 'unverified-checks'],
  ['non-hexadecimal tested SHA', snapshot => {
    snapshot.checks[0].testedEvidence.testedSha = 'z'.repeat(40)
  }, 'unverified-checks'],
  ['tested SHA equals PR head', snapshot => {
    snapshot.checks[0].testedEvidence.testedSha = snapshot.binding.headSha
  }, 'unverified-checks'],
  ['tested SHA equals base', snapshot => {
    snapshot.checks[0].testedEvidence.testedSha = snapshot.binding.baseSha
  }, 'unverified-checks'],
  ['missing review approval', snapshot => { snapshot.approvals = [] }, 'non-actionable-approvals'],
  ['non-actionable review approval', snapshot => { snapshot.approvals[0].actionable = false }, 'non-actionable-approvals'],
  ['wrong review revision', snapshot => { snapshot.approvals[0].headSha = snapshot.binding.baseSha }, 'non-actionable-approvals'],
  ['blocked dependency', snapshot => { snapshot.dependencies[0].state = 'blocked' }, 'blocked-dependency'],
  ['missing dependency evidence', snapshot => { snapshot.dependencies = [] }, 'blocked-dependency'],
]

for (const [name, change, reason] of denials) {
  test(`${name} denies both recording and evaluation`, async () => {
    const atApproval = fixture()
    change(atApproval.state.snapshot)
    assert.deepEqual(await atApproval.approve(), denied(reason))
    assert.deepEqual(await atApproval.evaluate(), denied('unknown-permit'))

    const atEvaluation = fixture()
    assert.equal((await atEvaluation.approve()).kind, 'approval-recorded')
    const validSnapshot = structuredClone(atEvaluation.state.snapshot)
    change(atEvaluation.state.snapshot)
    assert.deepEqual(await atEvaluation.evaluate(), denied(reason))
    atEvaluation.state.snapshot = validSnapshot
    assert.equal((await atEvaluation.evaluate()).kind, 'would-allow')
  })
}

test('an unavailable repository or invalid trusted clock fails closed', async () => {
  const f = fixture()
  f.state.nowMs = NaN
  assert.deepEqual(await f.approve(), denied('unknown-clock'))
  f.state.nowMs = 1_000
  assert.equal((await f.approve()).kind, 'approval-recorded')
  f.state.nowMs--
  assert.deepEqual(await f.evaluate(), denied('unknown-clock'))
  f.repository.transact = async () => { throw new Error('unavailable') }
  assert.deepEqual(await f.evaluate(), denied('repository-unavailable'))
})
