const HEARTBEAT_TTL_MS = 60_000;
const PLACEMENTS = new Map([
  ["llm-01", "LLM-01"],
  ["ws-01", "WS-01"],
  ["cloud", "クラウド"],
]);

const CI_LABELS = new Map([
  ["success", "CI 成功"],
  ["running", "CI 実行中"],
  ["queued", "CI 待機中"],
  ["failure", "CI 失敗"],
  ["cancelled", "CI 中止"],
]);

const validId = value => typeof value === "string" && value.trim().length > 0 && value.length <= 128;
const validTime = value => Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15;
const phaseOf = record => typeof record.phase === "string" && record.phase.trim() ? record.phase : null;
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function observations(records, now, matches) {
  if (!Array.isArray(records)) return [];
  return records.filter(record => record && validId(record.id) && validTime(record.observedAt) &&
    record.observedAt <= now && matches(record)).sort((a, b) =>
    a.observedAt - b.observedAt || compareText(a.id, b.id) ||
    compareText(JSON.stringify(a, Object.keys(a).sort()), JSON.stringify(b, Object.keys(b).sort())));
}

// Harness event IDs are immutable. Redelivery cannot extend a heartbeat's lease.
function uniqueEvents(records) {
  const seen = new Set();
  return records.filter(record => {
    if (seen.has(record.id)) return false;
    seen.add(record.id);
    return true;
  });
}

function taskPlan(state, task, now) {
  const plan = observations(state?.plans, now, record => record.taskId === task.id &&
    (record.status === "waiting" || record.status === "planned")).at(-1);
  if (plan) return { status: plan.status, phase: phaseOf(plan), observedAt: plan.observedAt };
  return task.planned === true ? { status: "planned", phase: null, observedAt: null } : null;
}

// A synthetic assignment binds the task, run and runner independently of pulse contents.
function bindingsFor(records, taskId, now) {
  const bindings = new Map();
  for (const binding of Array.isArray(records) ? records : []) {
    if (binding?.taskId !== taskId || !validId(binding.runId) || !validId(binding.runnerId) ||
        !validTime(binding.startedAt) || binding.startedAt > now) continue;
    if (!bindings.has(binding.runId)) {
      bindings.set(binding.runId, binding);
    } else {
      const first = bindings.get(binding.runId);
      if (first && (first.runnerId !== binding.runnerId || first.startedAt !== binding.startedAt)) {
        bindings.set(binding.runId, null);
      }
    }
  }
  return [...bindings.values()].filter(Boolean);
}

function connectionChanges(records, runnerId, now) {
  const events = uniqueEvents(observations(records, now, event => event.runnerId === runnerId &&
    (event.status === "connected" || event.status === "disconnected")));
  const byTime = new Map();
  for (const event of events) {
    // At the same instant a disconnect takes precedence.
    if (byTime.get(event.observedAt)?.status !== "disconnected") byTime.set(event.observedAt, event);
  }
  const changes = [];
  for (const event of byTime.values()) {
    if (changes.at(-1)?.status !== event.status) changes.push(event);
  }
  return changes;
}

function projectRun(harness, binding, now) {
  const {taskId, runId, runnerId, startedAt} = binding;
  const events = uniqueEvents(observations(harness.heartbeats, now, event =>
    event.taskId === taskId && event.runId === runId && event.runnerId === runnerId &&
    event.observedAt >= startedAt && (event.status === "active" || event.status === "completed")));
  if (events.some(event => event.status === "completed")) return null;

  const changes = connectionChanges(harness.connections, runnerId, now);
  const pulse = events.findLast(event => {
    const connection = changes.findLast(change => change.observedAt <= event.observedAt);
    if (!connection) return true;
    return connection.status === "connected" &&
      (connection === changes[0] || event.observedAt > connection.observedAt);
  });
  if (!pulse) return null;

  const connection = changes.at(-1);
  let freshness = "fresh";
  if (connection?.status === "disconnected") freshness = "disconnected";
  else if (connection && pulse.observedAt < connection.observedAt) freshness = "awaiting-heartbeat";
  else if (now - pulse.observedAt > HEARTBEAT_TTL_MS) freshness = "expired";

  return { runId, phase: phaseOf(pulse), runner: PLACEMENTS.get(runnerId) ?? null,
    freshness, observedAt: pulse.observedAt };
}

/** Count the task once. Each open run keeps its own last accepted observation. */
export function activity(state, task, now) {
  if (!validId(task?.id) || !validTime(now)) return { kind: "unknown", plan: null, runs: [] };
  const plan = taskPlan(state, task, now);
  const harness = state?.harness ?? {};
  const runs = bindingsFor(harness.runs, task.id, now)
    .map(binding => projectRun(harness, binding, now))
    .filter(Boolean)
    .sort((a, b) => Number(b.freshness === "fresh") - Number(a.freshness === "fresh") ||
      compareText(a.runId, b.runId));
  let kind = "unknown";
  if (runs.some(run => run.freshness === "fresh")) kind = "active";
  else if (runs.length) kind = "stale";
  else if (plan) kind = "waiting";
  return { kind, plan, runs };
}

function latestGithubSnapshot(records, task, now, matches) {
  if (!validId(task?.id) || !validId(task.repositoryId) || !validTime(now)) return null;
  return uniqueEvents(observations(records, now, record => record.taskId === task.id &&
    record.repositoryId === task.repositoryId && matches(record))).at(-1) ?? null;
}

/** A projected Actions check can belong to a task even without a pull request. */
export function actions(state, task) {
  const snapshot = latestGithubSnapshot(state?.githubActions, task, state?.now,
    record => validId(record.status));
  if (!snapshot) return null;
  return { repositoryId: snapshot.repositoryId, pr: validId(snapshot.pr) ? snapshot.pr : null,
    status: CI_LABELS.has(snapshot.status) ? snapshot.status : "unknown", observedAt: snapshot.observedAt };
}

/** Latest PR/CI history entry for this repository's task. */
export function review(state, task) {
  const snapshot = latestGithubSnapshot(state?.githubReviews, task, state?.now, record => validId(record.pr));
  if (!snapshot) return null;
  const ciStatus = CI_LABELS.has(snapshot.ciStatus) ? snapshot.ciStatus : "unknown";
  return { repositoryId: snapshot.repositoryId, pr: snapshot.pr, ciStatus,
    ci: CI_LABELS.get(ciStatus) ?? "CI 状態不明", observedAt: snapshot.observedAt };
}
