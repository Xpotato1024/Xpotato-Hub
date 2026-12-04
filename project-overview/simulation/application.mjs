import { decide, workflow } from "./domain.mjs";

function contributorCommands(task, target, agent) {
  const commands = [];
  if (!task.outputs[agent] && task.runs[agent] === "idle") {
    commands.push({ type: "mockRuns.observe", target, agent, status: "running" });
  }
  commands.push({ type: "mockWork.publish", target, agent });
  return commands;
}

function joinCommand(target) {
  return { type: "mockWork.join", target };
}

/** Preview the domain gate used by an individual contributor publication. */
export function decidePublishContributor(state, task, target, agent) {
  return decide(state, contributorCommands(task, target, agent)[0]);
}

/** Preview the domain gate used by Gemini's join. */
export function decideJoinContributors(state, target) {
  return decide(state, joinCommand(target));
}

/** Record one contributor's start when needed, then publish through the session. */
export function publishContributor(session, task, target, agent) {
  let result;
  for (const command of contributorCommands(task, target, agent)) {
    result = session.mock(command);
    if (!result.ok) return result;
  }
  return result;
}

/** Join the exact task revision through the domain command. */
export function joinContributors(session, target) {
  return session.mock(joinCommand(target));
}

/** Preserve the standalone shortcut while reusing the same contributor and join use cases. */
export function prepareOutputs(session, task, target) {
  for (const agent of workflow.branchAgents) {
    if (task.outputs[agent]) continue;
    const published = publishContributor(session, task, target, agent);
    if (!published.ok) return published;
  }
  return joinContributors(session, target);
}
