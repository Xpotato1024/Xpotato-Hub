import { authorize, executionState, fail } from '../domain/workflow.mjs';

// Passive handoff record. There is no execution client, command interpreter,
// shell, cloud-task creation, environment provisioning, or network call here.
export function delegationContract(data, taskId, principal) {
  authorize(principal, taskId);
  const task = data.tasks.find(t => t.id === taskId), item = data.workflow?.items.find(i => i.taskId === taskId), run = item?.runs.at(-1);
  if (!task || !item || !run || !['claimed', 'running', 'waiting'].includes(executionState(item)) || run.result || run.reconciledAt || run.actor.id !== principal.id || run.actor.kind !== principal.kind) fail('有効な所有claimが必要です', 409);
  return {
    contractVersion: 1, taskId, revision: data.revision,
    executionRef: { runId: run.id, fence: run.fence, leaseUntil: run.leaseUntil },
    authorizedEnvironment: run.environment,
    delegationAdapter: principal.kind === 'dot' ? 'existing-cloud-tasks' : principal.kind === 'human' ? 'human-local' : 'future-local-agent-unconnected',
    authorizationRecord: { actorId: principal.id, actorKind: principal.kind, scope: run.scope, approvalRef: run.approvalRef },
    taskData: { title: task.title, nextAction: item.nextAction, evidenceUrl: task.sourceUrl, progressThread: task.progressThread },
    executionStartedByHub: false
  };
}
