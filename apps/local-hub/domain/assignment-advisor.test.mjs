import assert from 'node:assert/strict';
import test from 'node:test';
import { adviseAssignments } from './assignment-advisor.mjs';

const nowMs = 1_800_000_000_000;
const target = { projectId: 'demo', repoId: 'example/hub', revision: 'rev-1', scope: 'docs', intent: 'update-guide' };
const task = (id, role = 'implement', extra = {}) => ({
  id, role, ...target, status: 'planned', dependencyIds: [],
  plan: { ...target, taskId: id, role, executionApproved: true, approvalRef: 'approval-1', intentRef: 'request-1' },
  ...extra
});
const agent = (id, roles = ['implement'], extra = {}) => ({
  id, roles, permissions: roles.map(role => ({ projectId: target.projectId, repoId: target.repoId, role })),
  status: 'active', heartbeatMs: nowMs - 1, capacity: 1, inUse: 0,
  estimatedMinutes: Object.fromEntries(roles.map(role => [role, 10])), ...extra
});
const snapshot = (tasks, agents, taskIds = tasks.map(({ id }) => id)) => ({
  tasks, agents, taskIds, nowMs, requestedBy: { kind: 'dot', id: 'dot-1' }
});
const advise = (tasks, agents, taskIds) => adviseAssignments(snapshot(tasks, agents, taskIds)).recommendations;

test('orders siblings and ties by ID, respects reported occupancy and leaves the snapshot untouched', () => {
  const input = snapshot([task('c'), task('b'), task('a')], [agent('z'), agent('a', ['implement'], { capacity: 2, inUse: 1 })]);
  const before = structuredClone(input);
  const result = adviseAssignments(input);
  assert.deepEqual(result.requestedBy, { kind: 'dot', id: 'dot-1' });
  assert.deepEqual(result.recommendations.map(r => [r.taskId, r.agentId, r.reason]), [
    ['a', 'a', 'eligible'], ['b', 'z', 'eligible'], ['c', null, 'no-candidate']
  ]);
  assert.deepEqual(adviseAssignments({ ...input, tasks: input.tasks.toReversed(), agents: input.agents.toReversed(), taskIds: input.taskIds.toReversed() }), result);
  assert.deepEqual(input, before);
});

test('uses the agent estimate for the requested role and allows only specified requests to consume slots', () => {
  const roles = ['research', 'test'];
  const agents = [agent('a', roles, { estimatedMinutes: { research: 20, test: 5 } }), agent('z', roles)];
  const [research, verification] = advise([task('a-omitted', 'test'), task('b-research', 'research'), task('c-test', 'test')], agents, ['b-research', 'c-test']);
  assert.deepEqual([research.agentId, research.estimatedMinutes, verification.agentId], ['z', 10, 'a']);
});

test('requires an exact registered project, repository and role in addition to adapter capability', () => {
  const [result] = advise([task('work')], [
    agent('adapter-only', ['implement'], { permissions: [] }),
    agent('wrong-project', ['implement'], { permissions: [{ projectId: 'other', repoId: target.repoId, role: 'implement' }] }),
    agent('wildcard', ['implement'], { permissions: [{ projectId: target.projectId, repoId: '*', role: 'implement' }] }),
    agent('wrong-repo', ['implement'], { permissions: [{ projectId: target.projectId, repoId: 'example/Hub', role: 'implement' }] }),
    agent('wrong-role', ['implement'], { permissions: [{ projectId: target.projectId, repoId: target.repoId, role: 'test' }] }),
    agent('no-capability', ['test'], { permissions: [{ projectId: target.projectId, repoId: target.repoId, role: 'implement' }] })
  ]);
  assert.equal(result.reason, 'no-candidate');
  assert.deepEqual(result.candidates.map(c => c.reason), ['permission', 'capability', 'permission', 'permission', 'permission', 'permission']);
});

test('keeps every original implementer out of review and requires known authorship', () => {
  const agents = [agent('author-a', ['review']), agent('author-b', ['review']), agent('independent', ['review'])];
  const [unknown, review] = advise([
    task('a-unknown', 'review'), task('b-review', 'review', { originalImplementerIds: ['author-a', 'author-b'] })
  ], agents);
  assert.equal(unknown.reason, 'review-authorship');
  assert.equal(review.agentId, 'independent');
  assert.deepEqual(review.candidates.slice(0, 2).map(c => c.reason), ['review-conflict', 'review-conflict']);
});

test('blocks an unplanned task and missing or mismatched approval, scope and intent records', () => {
  const work = task('work');
  const variants = [
    [{ status: 'awaiting-review' }, 'task-not-planned'],
    [{ plan: undefined }, 'plan-mismatch'],
    [{ scope: 'src' }, 'plan-mismatch'],
    [{ intent: 'other' }, 'plan-mismatch'],
    [{ revision: 'rev-2' }, 'plan-mismatch'],
    [{ plan: { ...work.plan, taskId: 'other' } }, 'plan-mismatch'],
    [{ plan: { ...work.plan, role: 'test' } }, 'plan-mismatch'],
    [{ plan: { ...work.plan, executionApproved: 'true' } }, 'approval-unconfirmed'],
    [{ plan: { ...work.plan, approvalRef: '' } }, 'approval-unconfirmed'],
    [{ plan: { ...work.plan, intentRef: '' } }, 'intent-unconfirmed']
  ];
  for (const [change, reason] of variants) {
    const [result] = advise([{ ...work, ...change }], [agent('a')]);
    assert.equal(result.reason, reason);
    assert.equal(result.agentId, null);
  }
});

test('requires completed evaluation evidence for every ancestor and the same revision', () => {
  const work = task('work', 'implement', { dependencyIds: ['mid'] });
  const evaluation = { status: 'completed', revision: target.revision, evidenceRef: 'proof-1' };
  const mid = task('mid', 'implement', { status: 'completed', evaluation, dependencyIds: ['base'] });
  for (const change of [
    { status: 'awaiting-review', evaluation }, { status: 'completed' },
    { status: 'completed', evaluation: { ...evaluation, evidenceRef: '' } },
    { status: 'completed', evaluation: { ...evaluation, revision: 'old' } }
  ]) {
    const [result] = advise([work, mid, task('base', 'implement', change)], [agent('a')], ['work']);
    assert.deepEqual([result.reason, result.dependencyId], ['dependency-incomplete', 'base']);
  }
  const [result] = advise([work, mid, task('base', 'implement', { status: 'completed', evaluation })], [agent('a')], ['work']);
  assert.equal(result.agentId, 'a');
});

test('reports unknown dependencies and cycles even through incomplete items', () => {
  const work = task('work', 'implement', { dependencyIds: ['mid'] });
  for (const [dependencyId, reason] of [['unknown', 'dependency-unknown'], ['work', 'dependency-cycle'], ['mid', 'dependency-cycle']]) {
    const [result] = advise([work, task('mid', 'implement', { dependencyIds: [dependencyId] })], [agent('a')], ['work']);
    assert.deepEqual([result.reason, result.dependencyId, result.agentId], [reason, dependencyId, null]);
  }
});

test('rejects future, stale, offline, invalid, duplicate and exhausted agent records visibly', () => {
  const [result] = advise([task('work')], [
    agent('duplicate'), agent('duplicate', ['test']), agent('future', ['implement'], { heartbeatMs: nowMs + 1 }),
    agent('invalid-capacity', ['implement'], { capacity: 33 }),
    agent('invalid-estimate', ['implement'], { estimatedMinutes: {} }),
    agent('missing-heartbeat', ['implement'], { heartbeatMs: undefined }),
    agent('offline', ['implement'], { status: 'offline' }), agent('stale', ['implement'], { heartbeatMs: nowMs - 60_001 }),
    agent('zero', ['implement'], { capacity: 0 }), agent('busy', ['implement'], { inUse: 1 }),
    agent('fresh-limit', ['implement'], { heartbeatMs: nowMs - 60_000 })
  ]);
  assert.equal(result.agentId, 'fresh-limit');
  assert.deepEqual(result.candidates.map(c => [c.agentId, c.reason]), [
    ['busy', 'capacity'], ['duplicate', 'duplicate-agent'], ['fresh-limit', 'eligible'], ['future', 'heartbeat-future'],
    ['invalid-capacity', 'invalid-agent'], ['invalid-estimate', 'invalid-agent'], ['missing-heartbeat', 'invalid-agent'],
    ['offline', 'offline'], ['stale', 'heartbeat-stale'], ['zero', 'capacity']
  ]);
});

test('rejects invalid snapshot inputs and reserves recommendation for Dot or an orchestrator', () => {
  const input = snapshot([task('work')], [agent('a')]);
  for (const change of [
    { nowMs: NaN }, { agents: null }, { tasks: [task('work'), task('work')] },
    { tasks: [task('work', 'implement', { dependencyIds: undefined })] },
    { taskIds: ['work', 'work'] }, { taskIds: ['missing'] }
  ]) {
    const result = adviseAssignments({ ...input, ...change });
    assert.equal(result.reason, 'invalid-snapshot');
    assert.deepEqual(result.recommendations, []);
  }
  assert.equal(adviseAssignments({ ...input, requestedBy: { kind: 'reviewer', id: 'reviewer-1' } }).reason, 'invalid-requester');
  assert.equal(adviseAssignments({ ...input, requestedBy: { kind: 'orchestrator', id: 'orchestrator-1' } }).recommendations[0].agentId, 'a');
});
