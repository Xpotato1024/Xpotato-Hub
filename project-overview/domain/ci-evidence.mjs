// Inputs are normalized, atomic snapshots from the synthetic adapter.
const minute = 60_000;
const binding = ["source", "repositoryId", "taskId", "pr", "revision", "headSha", "baseSha",
  "sha", "workflow", "runId", "attempt"];
const terminal = ["failure", "timed_out", "cancelled", "neutral", "skipped", "success"];
const jobStates = new Set([...terminal, "running", "queued", "unknown"]);
const sameRun = (record, target) => binding.every(key => record?.[key] === target[key]);
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const key = value => typeof value === "string" && value.trim().length > 0 && value.length <= 160;
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const list = value => Array.isArray(value) ? value : [];

function validTarget(target) {
  return target?.source === "synthetic-actions" && key(target.workflow) &&
    positive(target.pr) && sha(target.headSha) && sha(target.baseSha) &&
    sha(target.sha) && ["pr-head", "merge-candidate", "merge-group"].includes(target.revision) &&
    (target.revision !== "pr-head" || target.sha === target.headSha);
}

function validKeys(keys) {
  return Array.isArray(keys) && keys.every(key) && new Set(keys).size === keys.length;
}

function startedRemediation(events, target, run, jobs, now) {
  return list(events).some(event => {
    if (event?.source !== "synthetic-agent" || event.kind !== "remediation-started" ||
        !sameRun(event.target, target) || !timestamp(event.at) || event.at > now) return false;
    if (event.jobId === null) {
      return run.status === "failure" && timestamp(run.completedAt) &&
        run.completedAt <= run.observedAt && event.at >= run.completedAt;
    }
    return jobs.some(job => job.status === "failure" && job.id === event.jobId &&
      job.at !== null && event.at >= job.at);
  });
}

function estimate(history, run, now) {
  if (!key(run.shape) || !timestamp(run.startedAt) || run.startedAt > run.observedAt) return null;
  const durations = new Map();
  for (const sample of list(history)) {
    if (sample?.source !== run.source || sample.repositoryId !== run.repositoryId ||
        sample.workflow !== run.workflow || sample.shape !== run.shape || sample.revision !== run.revision ||
        sample.status !== "success" || !key(sample.runId) || sample.runId === run.runId ||
        !timestamp(sample.startedAt) || !timestamp(sample.completedAt) || sample.completedAt <= sample.startedAt ||
        sample.completedAt > run.startedAt || now - sample.completedAt > 30 * 24 * 60 * minute) continue;
    // Each independent run contributes once. Conflicting duplicates are unusable.
    const duration = sample.completedAt - sample.startedAt;
    if (durations.has(sample.runId) && durations.get(sample.runId) !== duration) durations.set(sample.runId, null);
    else durations.set(sample.runId, duration);
  }
  const sorted = [...durations.values()].filter(value => value !== null).sort((a, b) => a - b);
  if (sorted.length < 3) return null;
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const remaining = median - (now - run.startedAt);
  return remaining > 0 ? Math.ceil(remaining / minute) : null;
}

/** Resolve only the current target. Legacy PR records and agent activity are separate facts. */
export function ciEvidence(input, task, now) {
  const result = {status:"unknown", jobs:[], progress:null, etaMinutes:null, remediation:null,
    pr:null, workflow:null, revision:null, sha:null, attempt:null, observedAt:null};
  if (!input || !timestamp(now)) return {...result, decision:"unknown"};
  const targets = list(input.targets).filter(row => row?.repositoryId === task.repositoryId && row.taskId === task.id);
  result.decision = "unknown";
  if (targets.length !== 1 || !validTarget(targets[0])) return result;
  const target = targets[0];
  const decisions = list(input.reviewDecisions).filter(row => row?.source === "synthetic-review" &&
    row.taskId === target.taskId && row.repositoryId === target.repositoryId && row.pr === target.pr &&
    row.revision === target.revision && row.sha === target.sha && timestamp(row.observedAt) && row.observedAt <= now);
  const latestDecision = Math.max(...decisions.map(row => row.observedAt));
  const currentDecisions = decisions.filter(row => row.observedAt === latestDecision);
  if (currentDecisions.length === 1 && ["approved", "changes", "excluded"].includes(currentDecisions[0].decision)) {
    result.decision = currentDecisions[0].decision;
  }
  Object.assign(result, {pr:target.pr, workflow:target.workflow, revision:target.revision, sha:target.sha,
    attempt:positive(target.attempt) ? target.attempt : null});
  if (key(target.originLabel)) result.originLabel = target.originLabel;
  const policy = target.policy?.source === "synthetic-policy" ? target.policy : null;
  const required = validKeys(policy?.requiredJobs) ? policy.requiredJobs : [];
  if (!Array.isArray(input.snapshots)) return result;
  const snapshots = key(target.runId) && positive(target.attempt) ? input.snapshots.filter(row =>
    sameRun(row, target) && positive(row.version) && timestamp(row.observedAt) && row.observedAt <= now) : [];
  if (!snapshots.length) {
    if (required.length) {
      result.status = "required";
      result.jobs = required.map(id => ({id, name:id, status:"missing", at:null}));
    }
    else if (policy?.applicable === false) result.status = "excluded";
    return result;
  }
  // The adapter retains its source-version watermark across reads and reconnects.
  if (snapshots.some(row => row.version > target.snapshotVersion)) return result;
  const latest = snapshots.filter(row => row.version === target.snapshotVersion);
  if (latest.length !== 1) return result;
  const run = latest[0];
  result.observedAt = run.observedAt;
  if (now - run.observedAt > 5 * minute) return {...result, status:"stale"};
  if (!Array.isArray(run.jobs) || !validKeys(run.jobs.map(job => job?.id))) return result;
  const ids = new Set(run.jobs.map(job => job.id));
  result.jobs = run.jobs.map(job => ({
    id:job.id, name:key(job.name) ? job.name : job.id,
    status:jobStates.has(job.status) && !(timestamp(job.at) && job.at > run.observedAt) ? job.status : "unknown",
    at:timestamp(job.at) && job.at <= run.observedAt ? job.at : null,
  }));
  for (const id of required) {
    if (!ids.has(id)) result.jobs.push({id, name:id, status:"missing", at:null});
  }
  const has = state => result.jobs.some(job => job.status === state);
  const complete = run.inventoryComplete === true && validKeys(run.jobIds) && ids.size > 0 &&
    run.jobIds.length === ids.size && run.jobIds.every(id => ids.has(id)) && !has("missing");
  if (complete) result.progress = {
    done:result.jobs.filter(job => terminal.includes(job.status)).length,
    total:ids.size, passed:result.jobs.filter(job => job.status === "success").length,
  };
  const active = run.status === "running" || run.status === "queued";
  if (active && result.progress && result.progress.done === result.progress.total) result.progress = null;
  if (run.status === "failure" || has("failure")) {
    result.status = "failure";
    result.remediation = startedRemediation(input.remediations, target, run, result.jobs, now) ? "started" : "unstarted";
  } else if (run.status === "timed_out" || has("timed_out")) result.status = "timed_out";
  else if (run.status === "cancelled" || has("cancelled")) result.status = "cancelled";
  else if (has("missing")) result.status = "required";
  else if (run.status === "running" || has("running")) {
    result.status = "running";
    if (run.status === "running") result.etaMinutes = estimate(input.history, run, now);
  } else if (run.status === "queued" || has("queued")) result.status = "queued";
  else if (run.status === "neutral" || run.status === "skipped") result.status = run.status;
  else if (has("unknown") || !complete) result.status = "unknown";
  else if (has("neutral")) result.status = "neutral";
  else if (has("skipped")) result.status = "skipped";
  else if (run.status === "success") result.status = "success";
  return result;
}

export function ciEvaluationRecords(input, task, now) {
  const groups = new Map();
  for (const target of list(input?.targets)) {
    if (target?.repositoryId !== task.repositoryId || target?.taskId !== task.id || !validTarget(target)) continue;
    const id = JSON.stringify([target.pr, target.revision, target.sha, target.workflow]);
    const previous = groups.get(id) ?? [];
    previous.push(target);
    groups.set(id, previous);
  }
  return groups.size ? [...groups.values()].map(targets => ciEvidence({...input, targets}, task, now)) :
    [ciEvidence(input, task, now)];
}
