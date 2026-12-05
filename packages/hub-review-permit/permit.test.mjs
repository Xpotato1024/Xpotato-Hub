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

const denials = [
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

    const atEvaluation = fixture()
    assert.equal((await atEvaluation.approve()).kind, 'approval-recorded')
    change(atEvaluation.state.snapshot)
    assert.deepEqual(await atEvaluation.evaluate(), denied(reason))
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
