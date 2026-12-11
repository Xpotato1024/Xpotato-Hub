import { adviseAssignments } from '../domain/assignment-advisor.mjs';
import { buildProjectRoleRoster } from '../domain/project-role-roster.mjs';
import { executionState } from '../domain/workflow.mjs';
import { loadData, localProjectId } from '../storage/store.mjs';

const depthLimit = 128;
const unavailable = { status:'unavailable', tasks:[], dispatchAuthorized:false };
const bounded = value => Array.isArray(value) && value.length <= depthLimit;
const knownCapacityFailures = new Set(['offline', 'capacity']);

export async function readAssignmentReadiness({ dataPath, projectId, principal, readSnapshot, clock }) {
  if (principal?.kind !== 'agent' || principal.role !== 'orchestrator' ||
      principal.projectId !== projectId || !bounded(principal.taskIds)) return unavailable;
  const data = await loadData(dataPath);
  const granted = new Set(principal.taskIds);
  const current = new Map(data.tasks
    .filter(task => granted.has(task.id) && localProjectId(task.project) === projectId)
    .map(task => [task.id, task]));
  const allowedIds = [...current.keys()].sort();
  if (!allowedIds.length) return { status:'observed', revision:data.revision, tasks:[], dispatchAuthorized:false };
  let source;
  try { source = await readSnapshot(Object.freeze({ projectId, revision:data.revision, taskIds:Object.freeze(allowedIds) })); }
  catch { return unavailable; }
  const nowMs = clock();
  if (source?.project?.projectId !== projectId || source.revision !== data.revision ||
      !Number.isSafeInteger(source.validUntilMs) || nowMs >= source.validUntilMs ||
      !bounded(source.project.actors) || !bounded(source.observations) || !bounded(source.tasks) ||
      (await loadData(dataPath)).revision !== data.revision) return unavailable;
  const visible = source.tasks.filter(row => current.has(row?.id) && row.projectId === projectId);
  if (new Set(visible.map(row => row.id)).size !== visible.length ||
      visible.some(row => !bounded(row.dependencyIds))) return unavailable;
  const execution = new Map((data.workflow?.items ?? []).map(item => [item.taskId,item]));
  const isReady = row => {
    const item = execution.get(row.id);
    return executionState(item, nowMs) === 'ready' && item.executionApproved === true &&
      item.approvalRef === row.plan?.approvalRef && item.scope === row.scope;
  };
  const eligible = visible.filter(row => current.get(row.id).status !== '完了' &&
    isReady(row)).map(row => row.id);
  const tasks = visible.map(row => current.get(row.id).status === '完了' ? row :
    {...row, evaluation:undefined, status:eligible.includes(row.id) ? row.status : 'not-ready'});
  const roster = buildProjectRoleRoster({project:source.project,observations:source.observations,nowMs});
  const coverage = source.coverage === 'complete' && roster.reason === undefined &&
    roster.issues.every(issue => issue.source === 'observation' && knownCapacityFailures.has(issue.reason));
  const advice = adviseAssignments({tasks, taskIds:eligible, agents:roster.agents, nowMs,
    requestedBy:{kind:'orchestrator',id:principal.id}});
  if (advice.reason) return unavailable;
  const decisions = new Map(advice.recommendations.map(row => [row.taskId,row]));
  return {status:'observed',revision:data.revision,dispatchAuthorized:false,
    tasks:allowedIds.filter(taskId => current.get(taskId).status !== '完了').map(taskId => {
      const decision = decisions.get(taskId);
      const reason = decision?.reason;
      if (reason === 'eligible') return {taskId,state:'candidate'};
      if (reason === 'dependency-incomplete') return {taskId,state:'blocked',reason:'dependency'};
      if (['dependency-unknown','dependency-cycle'].includes(reason)) return {taskId,state:'unknown',reason:'dependency-unverified'};
      if (reason === 'no-candidate' && coverage) return {taskId,state:'blocked',reason:'no-ready-resource'};
      return {taskId,state:'unknown',reason:'readiness-unconfirmed'};
    })};
}
