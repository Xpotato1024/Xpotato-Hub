import { assignmentRoles, assignmentHeartbeatMaxAgeMs, assignmentMaxCapacity } from './assignment-advisor.mjs';

const actorFields = ['id', 'runnerId', 'roles', 'capacity', 'scopes', 'estimatedMinutes'];
const scopeFields = ['repoId', 'scope', 'role'];
const observationFields = ['id', 'projectId', 'runnerId', 'status', 'heartbeatMs', 'inUse'];

const id = value => typeof value === 'string' && value.length > 0 && value === value.trim() && !value.includes('*');
const count = value => Number.isSafeInteger(value) && value >= 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactFields = (value, fields) => record(value) && Object.keys(value).length === fields.length &&
  fields.every(field => Object.hasOwn(value, field));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function groupById(rows, field) {
  const groups = new Map();
  for (const row of rows) {
    const key = row?.[field];
    if (!id(key)) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function validActor(actor) {
  if (!exactFields(actor, actorFields) || !id(actor.id) || !id(actor.runnerId) ||
      !count(actor.capacity) || actor.capacity > assignmentMaxCapacity || !Array.isArray(actor.roles) ||
      !actor.roles.length || new Set(actor.roles).size !== actor.roles.length ||
      !Array.from(actor.roles).every(role => assignmentRoles.includes(role)) ||
      !exactFields(actor.estimatedMinutes, actor.roles) ||
      !actor.roles.every(role => count(actor.estimatedMinutes[role]) && actor.estimatedMinutes[role] > 0) ||
      !Array.isArray(actor.scopes)) return false;
  if (!Array.from(actor.scopes).every(scope => exactFields(scope, scopeFields) && id(scope.repoId) &&
      id(scope.scope) && actor.roles.includes(scope.role))) return false;
  return new Set(actor.scopes.map(({ repoId, scope, role }) => JSON.stringify([repoId, scope, role]))).size === actor.scopes.length;
}

function validObservation(row) {
  return exactFields(row, observationFields) && id(row.id) && id(row.projectId) && id(row.runnerId) &&
    ['active', 'offline'].includes(row.status) && count(row.heartbeatMs) && count(row.inUse);
}

function availabilityBlock(actor, row, nowMs) {
  if (!validObservation(row) || row.inUse > actor.capacity) return 'invalid-observation';
  if (row.runnerId !== actor.runnerId) return 'runner-mismatch';
  if (row.status === 'offline') return 'offline';
  if (row.heartbeatMs > nowMs) return 'heartbeat-future';
  if (nowMs - row.heartbeatMs > assignmentHeartbeatMaxAgeMs) return 'heartbeat-stale';
  if (row.inUse === actor.capacity) return 'capacity';
  return null;
}

// Inputs are caller-verified JSON snapshots. Only the project config supplies advisor authority.
export function buildProjectRoleRoster(input) {
  const { project, observations = [], nowMs } = input ?? {};
  if (!id(project?.projectId) || !Array.isArray(project.actors) || !Array.isArray(observations) || !count(nowMs)) {
    return { reason: 'invalid-roster-input', agents: [], issues: [] };
  }

  const { projectId, actors } = project;
  const agents = [];
  const issues = new Map();
  const report = (source, actorId, reason) => {
    const issue = { source, actorId: id(actorId) ? actorId : null, reason };
    issues.set(JSON.stringify(issue), issue);
  };
  const actorsById = groupById(actors, 'id');
  const actorsByRunner = groupById(actors, 'runnerId');
  const localObservations = [];

  for (const actor of actors) {
    if (!validActor(actor)) report('config', actor?.id, 'invalid-actor');
  }
  for (const row of observations) {
    const origin = record(row) && Object.hasOwn(row, 'projectId') ? row.projectId : undefined;
    if (origin !== projectId) {
      report('observation', null, id(origin) ? 'foreign-project' : 'invalid-observation');
      continue;
    }
    localObservations.push(row);
    if (!validObservation(row)) report('observation', row.id, 'invalid-observation');
  }
  const observationsById = groupById(localObservations, 'id');
  for (const [actorId, rows] of observationsById) {
    if (rows.length > 1) report('observation', actorId, 'duplicate-observation');
    if (!actorsById.has(actorId)) report('observation', actorId, 'unknown-actor');
  }

  for (const [actorId, rows] of actorsById) {
    if (rows.length > 1) report('config', actorId, 'duplicate-actor');
    const sharedRunner = rows.some(row => actorsByRunner.get(row.runnerId)?.some(other => other.id !== actorId));
    if (sharedRunner) report('config', actorId, 'duplicate-runner');
    const [actor] = rows;
    if (rows.length !== 1 || sharedRunner || !validActor(actor)) continue;
    const matches = observationsById.get(actorId) ?? [];
    if (matches.length !== 1) {
      if (!matches.length) report('observation', actorId, 'missing');
      continue;
    }
    const [row] = matches;
    const reason = availabilityBlock(actor, row, nowMs);
    if (reason) {
      report('observation', actorId, reason);
      continue;
    }
    agents.push({
      id: actorId, roles: [...actor.roles], capacity: actor.capacity, estimatedMinutes: { ...actor.estimatedMinutes },
      permissions: actor.scopes.map(({ repoId, scope, role }) => ({ projectId, repoId, scope, role })),
      status: row.status, heartbeatMs: row.heartbeatMs, inUse: row.inUse
    });
  }
  return {
    agents: agents.sort((a, b) => compare(a.id, b.id)),
    issues: [...issues.values()].sort((a, b) => compare(a.source, b.source) ||
      compare(a.actorId ?? '', b.actorId ?? '') || compare(a.reason, b.reason))
  };
}
