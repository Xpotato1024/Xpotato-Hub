import {actions, activity, review} from "../domain/activity.mjs";
import {ciEvaluationRecords, ciEvidence} from "../domain/ci-evidence.mjs";
import {projectOrigin} from "../domain/project-origin.mjs";

const ACTIVITY_KINDS = new Set(["active", "approval", "waiting", "stale", "unknown"]);
const PLAN_STATUSES = new Set(["planned", "waiting"]);
const RUN_FRESHNESSES = new Set(["fresh", "disconnected", "expired", "awaiting-heartbeat"]);
const RUNNER_LABELS = new Set(["LLM-01", "WS-01", "クラウド"]);
const ACTION_STATUSES = new Set(["running", "queued", "success", "failure", "cancelled", "unknown"]);
const ENTITY_FIELDS = {
  project: ["id", "name"],
  repository: ["id", "projectId", "name"],
  task: ["id", "projectId", "repositoryId", "code", "title", "edgesKnown", "gitBranch"],
};

function safeId(value) {
  if (typeof value === "string" && value.length > 0 && value.length <= 128) return value;
  if (Number.isSafeInteger(value)) return value;
  return null;
}

function safeText(value) {
  return typeof value === "string" && value.length <= 500 ? value : null;
}

function safeTimestamp(value) {
  return Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15 ? value : null;
}

function pickEntity(entity, type) {
  const fields = ENTITY_FIELDS[type];
  const result = {};
  for (const field of fields) {
    const value = entity?.[field];
    if (field === "id" || field === "projectId" || field === "repositoryId") {
      result[field] = safeId(value);
    } else if (field === "edgesKnown") {
      result[field] = value === true;
    } else {
      result[field] = safeText(value);
    }
  }
  return result;
}

function projectActivity(current) {
  const plan = current?.plan;
  const projectedPlan = plan && PLAN_STATUSES.has(plan.status) ? {
    status: plan.status,
    phase: safeText(plan.phase),
    observedAt: safeTimestamp(plan.observedAt),
  } : null;
  const runs = Array.isArray(current?.runs) ? current.runs.slice(0, 100).flatMap((run) => {
    if (!run || !safeId(run.runId) || !RUN_FRESHNESSES.has(run.freshness)) return [];
    const observedAt = safeTimestamp(run.observedAt);
    if (observedAt === null) return [];
    return [{
      runId: safeId(run.runId),
      runKey: safeText(run.runKey),
      registrationKey: safeId(run.registrationKey),
      sessionId: safeId(run.sessionId),
      provider: ["codex", "claude", "gemini", "local"].includes(run.provider) ? run.provider : null,
      tool: safeText(run.tool),
      alias: safeText(run.alias),
      location: RUNNER_LABELS.has(run.location) ? run.location : null,
      connection: ["connected", "disconnected"].includes(run.connection) ? run.connection : "unknown",
      status: run.status === "waiting-approval" ? "waiting-approval" : "active",
      parentAlias: safeText(run.parentAlias),
      parentRunKey: safeText(run.parentRunKey),
      phase: safeText(run.phase),
      runner: RUNNER_LABELS.has(run.runner) ? run.runner : null,
      freshness: run.freshness,
      observedAt,
    }];
  }) : [];

  return {
    kind: ACTIVITY_KINDS.has(current?.kind) ? current.kind : "unknown",
    plan: projectedPlan,
    runs,
  };
}

/** Compute the public facts once for each task in a clock frame. */
export function readTask(frame, task) {
  const cached = frame.byTask?.get(task.id);
  if (cached) return cached;
  const current = activity(frame.state, task, frame.now);
  const record = review(frame.state, task);
  const action = actions(frame.state, task);
  return {
    activity: projectActivity(current),
    ciRecords: ciEvaluationRecords(frame.state.ciEvidence, task, frame.now),
    ci: ciEvidence(frame.state.ciEvidence, task, frame.now),
    review: record && typeof record === "object" ? {
      repositoryId: safeId(record.repositoryId),
      pr: safeText(record.pr),
      ciStatus: safeText(record.ciStatus),
      ci: safeText(record.ci),
      observedAt: safeTimestamp(record.observedAt),
    } : null,
    actions: action && ACTION_STATUSES.has(action.status) ? {
      repositoryId: safeId(action.repositoryId),
      status: action.status,
      observedAt: safeTimestamp(action.observedAt),
      pr: safeText(action.pr),
      checkName: safeText(action.checkName),
      source: action.source === "GitHub Actions" ? action.source : null,
    } : null,
  };
}

export function prepareFrame(frame, tasks) {
  return {...frame, byTask:new Map(tasks.map(task => [task.id, readTask(frame, task)]))};
}

/** Explicit read-only JSON boundary, independent of HTTP and fixture ownership. */
export function overviewSnapshot(frame, {projects, repositories, tasks, edges}) {
  const now = safeTimestamp(frame.now);
  if (now === null) throw new TypeError("Expected a valid frame time");
  return {
    demo: true,
    label: "合成データの読み取り専用デモ",
    now,
    projects: projects.map(row => ({...pickEntity(row, "project"), origin: projectOrigin(row)})),
    repositories: repositories.map(row => pickEntity(row, "repository")),
    tasks: tasks.map(task => {
      const {activity, review, actions, ci} = readTask(frame, task);
      const {decision, ...evidence} = ci;
      return {...pickEntity(task, "task"), activity, review, actions, ci:evidence};
    }),
    edges: edges.map(edge => ({
      id: safeId(edge.id),
      from: safeId(edge.from),
      to: safeId(edge.to),
      certainty: ["confirmed", "candidate"].includes(edge.certainty) ? edge.certainty : "unknown",
      kind: edge.kind === "prerequisite" ? edge.kind : null,
      satisfied: typeof edge.satisfied === "boolean" ? edge.satisfied : null,
      source: safeText(edge.source),
      reason: safeText(edge.reason),
    })),
  };
}
