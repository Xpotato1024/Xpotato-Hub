const roles = Object.freeze(['implement', 'review', 'research', 'test']);
const targetFields = ['projectId', 'repoId', 'revision', 'scope', 'intent', 'role'];
const heartbeatMaxAgeMs = 60_000;
const maxCapacity = 32;

const text = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const count = value => Number.isSafeInteger(value) && value >= 0;
const list = (value, check) => Array.isArray(value) && Array.from(value).every(check);
const uniqueIds = value => list(value, text) && new Set(value).size === value.length;
const compareIds = (left, right) => left < right ? -1 : left > right ? 1 : 0;

export { roles as assignmentRoles, heartbeatMaxAgeMs as assignmentHeartbeatMaxAgeMs,
  maxCapacity as assignmentMaxCapacity };

function taskBlock(task) {
  if (task.status !== 'planned') return 'task-not-planned';
  const { plan } = task;
  if (plan?.taskId !== task.id || !roles.includes(task.role) ||
      [task.projectId, task.repoId].some(id => !text(id) || id.includes('*')) ||
      targetFields.some(key => !text(task[key]) || plan[key] !== task[key])) return 'plan-mismatch';
  if (plan.executionApproved !== true || !text(plan.approvalRef)) return 'approval-unconfirmed';
  if (!text(plan.intentRef)) return 'intent-unconfirmed';
  if (task.role === 'review' && (!uniqueIds(task.originalImplementerIds) || !task.originalImplementerIds.length)) {
    return 'review-authorship';
  }
  return null;
}

function dependencyBlock(task, tasks) {
  const active = new Set();
  const visited = new Set();
  const stack = [{ id: task.id, leaving: false }];
  let incomplete = null;
  while (stack.length) {
    const { id, leaving } = stack.pop();
    if (leaving) {
      active.delete(id);
      visited.add(id);
      continue;
    }
    if (visited.has(id)) continue;
    if (active.has(id)) return { reason: 'dependency-cycle', dependencyId: id };
    const item = tasks.get(id);
    if (!item) return { reason: 'dependency-unknown', dependencyId: id };
    const { evaluation } = item;
    if (id !== task.id && (item.status !== 'completed' || evaluation?.status !== 'completed' ||
        !text(item.revision) || evaluation.revision !== item.revision || !text(evaluation.evidenceRef))) {
      incomplete ??= { reason: 'dependency-incomplete', dependencyId: id };
    }
    active.add(id);
    stack.push({ id, leaving: true });
    for (const parentId of item.dependencyIds.toSorted().reverse()) stack.push({ id: parentId, leaving: false });
  }
  return incomplete;
}

function agentBlock(agent, nowMs) {
  if (!uniqueIds(agent.roles) || !agent.roles.every(role => roles.includes(role)) ||
      !list(agent.permissions, permission => text(permission?.projectId) && text(permission.repoId) &&
        roles.includes(permission.role) && (!Object.hasOwn(permission, 'scope') || text(permission.scope))) ||
      !['active', 'offline'].includes(agent.status) || !count(agent.heartbeatMs) ||
      !count(agent.capacity) || agent.capacity > maxCapacity || !count(agent.inUse) || agent.inUse > agent.capacity ||
      !agent.estimatedMinutes || !agent.roles.every(role => Object.hasOwn(agent.estimatedMinutes, role) &&
        count(agent.estimatedMinutes[role]) && agent.estimatedMinutes[role] > 0)) return 'invalid-agent';
  if (agent.status !== 'active') return 'offline';
  if (agent.heartbeatMs > nowMs) return 'heartbeat-future';
  if (nowMs - agent.heartbeatMs > heartbeatMaxAgeMs) return 'heartbeat-stale';
  return null;
}

function candidateBlock(entry, task) {
  if (entry.reason) return entry.reason;
  const { agent, proposed } = entry;
  if (!agent.roles.includes(task.role)) return 'capability';
  if (!agent.permissions.some(permission => permission.projectId === task.projectId &&
      permission.repoId === task.repoId && permission.role === task.role &&
      (!Object.hasOwn(permission, 'scope') || permission.scope === task.scope))) return 'permission';
  if (task.role === 'review' && task.originalImplementerIds.includes(agent.id)) return 'review-conflict';
  if (agent.inUse + proposed >= agent.capacity) return 'capacity';
  return null;
}

// Caller supplies a read snapshot. Capacity accounting applies only to this response.
export function adviseAssignments(snapshot) {
  const { requestedBy, tasks, agents, taskIds, nowMs } = snapshot ?? {};
  if (!text(requestedBy?.id) || !['dot', 'orchestrator'].includes(requestedBy.kind)) {
    return { reason: 'invalid-requester', recommendations: [] };
  }
  if (!count(nowMs) || !list(tasks, task => text(task?.id) && uniqueIds(task.dependencyIds)) ||
      !Array.isArray(agents) || !uniqueIds(taskIds)) return { reason: 'invalid-snapshot', recommendations: [] };
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  if (tasksById.size !== tasks.length || taskIds.some(id => !tasksById.has(id))) {
    return { reason: 'invalid-snapshot', recommendations: [] };
  }

  const roster = new Map();
  for (const agent of agents) {
    const agentId = text(agent?.id) ? agent.id : null;
    const reason = !agentId ? 'invalid-agent' : roster.has(agentId) ? 'duplicate-agent' : agentBlock(agent, nowMs);
    roster.set(agentId, { agent, reason, proposed: 0 });
  }
  const orderedRoster = [...roster].sort(([a], [b]) => compareIds(a ?? '', b ?? ''));

  const recommendations = [];
  for (const taskId of taskIds.toSorted()) {
    const task = tasksById.get(taskId);
    const result = { taskId, role: roles.includes(task.role) ? task.role : null, agentId: null, candidates: [] };
    const reason = taskBlock(task);
    const block = reason ? { reason } : dependencyBlock(task, tasksById);
    if (block) {
      recommendations.push({ ...result, ...block });
      continue;
    }
    const candidates = orderedRoster.map(([agentId, entry]) => {
      const reason = candidateBlock(entry, task);
      return reason ? { agentId, reason } : { agentId, reason: 'eligible', estimatedMinutes: entry.agent.estimatedMinutes[task.role] };
    });
    const best = candidates.filter(candidate => candidate.reason === 'eligible')
      .sort((a, b) => a.estimatedMinutes - b.estimatedMinutes || compareIds(a.agentId, b.agentId))[0];
    if (best) roster.get(best.agentId).proposed++;
    recommendations.push({ ...result, candidates, ...(best ?? { reason: 'no-candidate' }) });
  }
  return { requestedBy: { kind: requestedBy.kind, id: requestedBy.id }, recommendations };
}
