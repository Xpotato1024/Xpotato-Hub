import assert from 'node:assert/strict';
import test from 'node:test';
import { adviseAssignments } from './assignment-advisor.mjs';
import { buildProjectRoleRoster } from './project-role-roster.mjs';

const nowMs = 1_800_000_000_000;
const projectId = 'atlas';
const repoId = 'fictional-org/atlas';
const target = { projectId, repoId, scope: 'docs', revision: 'rev-1', intent: 'update-guide' };
const actor = (id, extra = {}) => ({
  id, runnerId: `runner-${id}`, roles: ['implement'], capacity: 2,
  scopes: [{ repoId, scope: 'docs', role: 'implement' }],
  estimatedMinutes: { implement: 12 }, ...extra
});
const observation = (id, extra = {}) => ({
  id, projectId, runnerId: `runner-${id}`, status: 'active', heartbeatMs: nowMs - 1, inUse: 0, ...extra
});
const input = (actors, observations) => ({ project: { projectId, actors }, observations, nowMs });
const task = (id, extra = {}) => {
  const work = { ...target, role: 'implement', ...extra };
  return { id, ...work, status: 'planned', dependencyIds: [],
    plan: { ...work, taskId: id, executionApproved: true, approvalRef: 'plan-1', intentRef: 'request-1' } };
};

test('projects only configured authority and shares remaining capacity across advisor tasks', () => {
  const snapshot = input([actor('aster'), actor('lumen')], [observation('aster', { inUse: 1 })]);
  const before = structuredClone(snapshot);
  const { agents, issues } = buildProjectRoleRoster(snapshot);
  assert.deepEqual(agents, [{
    id: 'aster', roles: ['implement'], capacity: 2,
    permissions: [{ projectId, repoId, scope: 'docs', role: 'implement' }],
    estimatedMinutes: { implement: 12 }, status: 'active', heartbeatMs: nowMs - 1, inUse: 1
  }]);
  assert.deepEqual(issues, [{ source: 'observation', actorId: 'lumen', reason: 'missing' }]);
  const tasks = [task('a'), task('b'), task('c', { scope: 'release' }), task('d', { projectId: 'other' }),
    task('e', { repoId: 'fictional-org/other' }), task('f', { role: 'test' })];
  const { recommendations } = adviseAssignments({
    agents, tasks, nowMs, taskIds: tasks.map(({ id }) => id), requestedBy: { kind: 'dot', id: 'local-dot' }
  });
  assert.deepEqual(recommendations.map(row => [row.agentId, row.candidates[0].reason]), [
    ['aster', 'eligible'], [null, 'capacity'], [null, 'permission'],
    [null, 'permission'], [null, 'permission'], [null, 'capability']
  ]);
  agents[0].roles.push('review');
  assert.deepEqual(snapshot, before);
});

test('requires fresh, active observations from the configured project and runner', () => {
  const ids = ['foreign', 'future', 'limit', 'offline', 'omitted', 'stale', 'wrong-runner', 'full', 'zero'];
  const { agents, issues } = buildProjectRoleRoster(input(ids.map(id => actor(id, id === 'zero' ? { capacity: 0 } : {})), [
    observation('foreign', { projectId: 'other' }), observation('future', { heartbeatMs: nowMs + 1 }),
    observation('limit', { heartbeatMs: nowMs - 60_000 }), observation('offline', { status: 'offline' }),
    observation('stale', { heartbeatMs: nowMs - 60_001 }),
    observation('wrong-runner', { runnerId: 'runner-replacement' }), observation('full', { inUse: 2 }), observation('zero')
  ]));
  assert.deepEqual(agents.map(({ id }) => id), ['limit']);
  assert.deepEqual(issues.map(({ actorId, reason }) => [actorId, reason]), [
    [null, 'foreign-project'], ['foreign', 'missing'], ['full', 'capacity'], ['future', 'heartbeat-future'],
    ['offline', 'offline'], ['omitted', 'missing'], ['stale', 'heartbeat-stale'], ['wrong-runner', 'runner-mismatch'],
    ['zero', 'capacity']
  ]);
  assert.deepEqual(buildProjectRoleRoster(input([actor('omitted')])).agents, []);
  const mixed = buildProjectRoleRoster(input([actor('limit')], [observation('limit', { projectId: 'other' }), observation('limit')]));
  assert.deepEqual(mixed.agents.map(({ id }) => id), ['limit']);
  assert.deepEqual(mixed.issues, [{ source: 'observation', actorId: null, reason: 'foreign-project' }]);
});

test('quarantines duplicate actors, aliased runners and ambiguous observations in either row order', () => {
  const actors = [
    actor('duplicate'), actor('duplicate', { capacity: -1 }), actor('aliased-a', { runnerId: 'shared' }),
    actor('aliased-b', { runnerId: 'shared' }), actor('two-hosts'), actor('repeated'), actor('ok')
  ];
  const observations = [
    observation('two-hosts'), observation('two-hosts', { runnerId: 'another-host' }),
    observation('repeated'), observation('repeated'), observation('ok')
  ];
  const result = buildProjectRoleRoster(input(actors, observations));
  assert.deepEqual(result.agents.map(({ id }) => id), ['ok']);
  assert.deepEqual(result.issues, [
    { source: 'config', actorId: 'aliased-a', reason: 'duplicate-runner' },
    { source: 'config', actorId: 'aliased-b', reason: 'duplicate-runner' },
    { source: 'config', actorId: 'duplicate', reason: 'duplicate-actor' },
    { source: 'config', actorId: 'duplicate', reason: 'invalid-actor' },
    { source: 'observation', actorId: 'repeated', reason: 'duplicate-observation' },
    { source: 'observation', actorId: 'two-hosts', reason: 'duplicate-observation' }
  ]);
  assert.deepEqual(buildProjectRoleRoster(input(actors.toReversed(), observations.toReversed())), result);
});

test('reports malformed and unknown rows without allowing observations to supply config', () => {
  const badActors = [
    actor('bad-capacity', { capacity: 33 }), actor('bad-estimate', { estimatedMinutes: { implement: 0 } }),
    actor('bad-role', { roles: ['deploy'] }), actor('duplicate-role', { roles: ['implement', 'implement'] }),
    actor('bad-scope', { scopes: [{ repoId, scope: '*', role: 'implement' }] }),
    actor('duplicate-scope', { scopes: [...actor('x').scopes, ...actor('x').scopes] }),
    actor('bad-runner', { runnerId: '' }), null
  ];
  const result = buildProjectRoleRoster(input([...badActors, actor('over-use'), actor('injected'), actor('ambiguous')], [
    observation('over-use', { inUse: 3 }), observation('injected', { roles: ['review'], capacity: 32 }),
    observation('ambiguous'), observation('ambiguous', { heartbeatMs: 'yesterday' }),
    observation('unregistered')
  ]));
  assert.deepEqual(result.agents, []);
  assert.equal(result.issues.filter(issue => issue.reason === 'invalid-actor').length, badActors.length);
  assert.deepEqual(result.issues.filter(issue => issue.source === 'observation').map(({ actorId, reason }) => [actorId, reason]), [
    ['ambiguous', 'duplicate-observation'], ['ambiguous', 'invalid-observation'],
    ['injected', 'invalid-observation'], ['over-use', 'invalid-observation'], ['unregistered', 'unknown-actor']
  ]);
  const missingOrigin = observation('missing-origin');
  delete missingOrigin.projectId;
  for (const row of [null, missingOrigin, observation('bad-origin', { projectId: 'atlas*' })]) {
    assert.deepEqual(buildProjectRoleRoster(input([], [row])).issues, [
      { source: 'observation', actorId: null, reason: 'invalid-observation' }
    ]);
  }
  for (const row of [
    observation('foreign-only', { projectId: 'other' }),
    observation('malformed-foreign', { projectId: 'other', heartbeatMs: 'yesterday' })
  ]) {
    assert.deepEqual(buildProjectRoleRoster(input([], [row])).issues, [
      { source: 'observation', actorId: null, reason: 'foreign-project' }
    ]);
  }
  for (const snapshot of [null, input({}, []), input([], null), { ...input([], []), nowMs: -1 }]) {
    assert.deepEqual(buildProjectRoleRoster(snapshot), { reason: 'invalid-roster-input', agents: [], issues: [] });
  }
});
