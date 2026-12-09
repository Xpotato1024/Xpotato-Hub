const HEARTBEAT_TTL_MS = 60_000;
const REGISTERED_PROVIDERS = new Set(["codex", "claude", "gemini", "local"]);
const REGISTERED_RUN_STATUSES = new Set(["active", "waiting-approval", "completed"]);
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

function hasRegisteredNamespace(state) {
  return state !== null && typeof state === "object" && Object.hasOwn(state, "agentRegistry");
}

function stableRecord(record) {
  return JSON.stringify(record, Object.keys(record).sort());
}

function uniqueNormalizedEvents(records, normalize) {
  const byId = new Map();
  const conflicts = new Set();
  for (const record of Array.isArray(records) ? records : []) {
    const event = normalize(record);
    if (!event) continue;
    const signature = stableRecord(event);
    const previous = byId.get(event.id);
    if (!previous) byId.set(event.id, { event, signature });
    else if (previous.signature !== signature) conflicts.add(event.id);
  }
  return [...byId.values()].filter(({event}) => !conflicts.has(event.id)).map(({event}) => event)
    .sort((a, b) => a.observedAt - b.observedAt || compareText(a.id, b.id) ||
      compareText(stableRecord(a), stableRecord(b)));
}

function registeredLocations(records) {
  const locations = new Map();
  const conflicts = new Set();
  for (const location of Array.isArray(records) ? records : []) {
    if (!validId(location?.id) || !validId(location?.label)) continue;
    const previous = locations.get(location.id);
    if (previous && previous !== location.label) conflicts.add(location.id);
    else locations.set(location.id, location.label);
  }
  for (const id of conflicts) locations.delete(id);
  return locations;
}

function registrationIdentity(binding) {
  return [binding.taskId, binding.provider, binding.sessionId, binding.runKey].join("\u0000");
}

function registeredBindings(records, task, now, locations) {
  const candidates = new Map();
  const conflicts = new Set();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || record.taskId !== task.id || !REGISTERED_PROVIDERS.has(record.provider) ||
        !validId(record.tool) || !validId(record.alias) || !validId(record.sessionId) ||
        !validId(record.runKey) || !validId(record.runId) || !validId(record.locationId) ||
        !locations.has(record.locationId) || !validTime(record.startedAt) || record.startedAt > now) continue;
    if (validId(task.projectId) && record.projectId !== task.projectId) continue;

    const binding = {
      taskId: task.id,
      projectId: validId(record.projectId) ? record.projectId : null,
      provider: record.provider,
      tool: record.tool,
      alias: record.alias,
      sessionId: record.sessionId,
      runKey: record.runKey,
      runId: record.runId,
      registrationKey: validId(record.registrationKey) ? record.registrationKey : null,
      locationId: record.locationId,
      location: locations.get(record.locationId),
      startedAt: record.startedAt,
      parentRunKey: validId(record.parentRunKey) ? record.parentRunKey : null,
    };
    const identity = registrationIdentity(binding);
    const signature = stableRecord(binding);
    const previous = candidates.get(identity);
    if (!previous) candidates.set(identity, { binding, signature });
    else if (previous.signature !== signature) conflicts.add(identity);
  }

  const bindings = [...candidates.entries()]
    .filter(([identity]) => !conflicts.has(identity))
    .map(([, candidate]) => candidate.binding);
  const runKeyCounts = new Map();
  for (const binding of bindings) runKeyCounts.set(binding.runKey, (runKeyCounts.get(binding.runKey) ?? 0) + 1);
  return bindings.filter(binding => runKeyCounts.get(binding.runKey) === 1);
}

function registeredEventMatches(event, binding) {
  return event?.taskId === binding.taskId && event?.provider === binding.provider &&
    event?.sessionId === binding.sessionId && event?.runKey === binding.runKey;
}

function registeredPulse(events, binding, now, connectionChanges) {
  const records = Array.isArray(events) ? events : [];
  if (records.some(event => validId(event?.id) && registeredEventMatches(event, binding) &&
      event.status === "completed" && validTime(event.observedAt) &&
      event.observedAt >= binding.startedAt && event.observedAt <= now)) return null;

  const normalized = uniqueNormalizedEvents(records, event => {
    if (!validId(event?.id) || !registeredEventMatches(event, binding) ||
        !REGISTERED_RUN_STATUSES.has(event.status) || !validTime(event.observedAt) ||
        event.observedAt < binding.startedAt || event.observedAt > now) return null;
    return {
      id: event.id,
      taskId: event.taskId,
      provider: event.provider,
      sessionId: event.sessionId,
      runKey: event.runKey,
      status: event.status,
      phase: phaseOf(event),
      observedAt: event.observedAt,
    };
  });
  return normalized.filter(event => event.status === "active" || event.status === "waiting-approval")
    .filter(event => {
      const connection = connectionChanges.findLast(change => change.observedAt <= event.observedAt);
      if (!connection) return true;
      return connection.status === "connected" &&
        (connection === connectionChanges[0] || event.observedAt > connection.observedAt);
    }).at(-1) ?? null;
}

function registeredConnectionChanges(connections, binding, now) {
  const byId = new Map();
  for (const event of Array.isArray(connections) ? connections : []) {
    if (!validId(event?.id) || !registeredEventMatches(event, binding) ||
        (event.status !== "connected" && event.status !== "disconnected") ||
        !validTime(event.observedAt) || event.observedAt < binding.startedAt || event.observedAt > now) continue;
    const normalized = {
      id: event.id,
      taskId: event.taskId,
      provider: event.provider,
      sessionId: event.sessionId,
      runKey: event.runKey,
      status: event.status,
      observedAt: event.observedAt,
    };
    if (!byId.has(normalized.id)) byId.set(normalized.id, []);
    byId.get(normalized.id).push(normalized);
  }

  const changes = [];
  for (const events of byId.values()) {
    const earliest = events.reduce((first, event) => event.observedAt < first.observedAt ? event : first);
    const signatures = new Set(events.map(stableRecord));
    if (signatures.size === 1) {
      changes.push(earliest);
    } else if (events.some(event => event.status === "disconnected")) {
      // Keep every possible disconnect boundary; ambiguous connects cannot undo one.
      const disconnectsByTime = new Map();
      for (const event of events) {
        if (event.status === "disconnected") disconnectsByTime.set(event.observedAt, event);
      }
      changes.push(...disconnectsByTime.values());
    } else {
      // A replayed connect ID cannot move a transition later and reopen a run.
      changes.push(earliest);
    }
  }
  changes.sort((a, b) => a.observedAt - b.observedAt || compareText(a.id, b.id));

  const byTime = new Map();
  for (const event of changes) {
    if (byTime.get(event.observedAt)?.status !== "disconnected") byTime.set(event.observedAt, event);
  }
  const transitions = [];
  for (const event of byTime.values()) {
    if (transitions.at(-1)?.status !== event.status) transitions.push(event);
  }
  return transitions;
}

function registeredConnection(changes) {
  const latest = changes.at(-1);
  return latest ? { status: latest.status, changedAt: latest.observedAt } :
    { status: "unknown", changedAt: null };
}

function parentAliases(bindings) {
  return new Map(bindings.map(binding => {
    if (!binding.parentRunKey || binding.parentRunKey === binding.runKey || !binding.projectId) {
      return [registrationIdentity(binding), null];
    }
    const matches = bindings.filter(candidate => candidate.taskId === binding.taskId &&
      candidate.projectId === binding.projectId && candidate.runKey === binding.parentRunKey);
    return [registrationIdentity(binding), matches.length === 1 ? matches[0].alias : null];
  }));
}

function projectRegisteredRun(registry, binding, now, parentAlias) {
  const changes = registeredConnectionChanges(registry?.connections, binding, now);
  const pulse = registeredPulse(registry?.events, binding, now, changes);
  if (!pulse) return null;
  const connection = registeredConnection(changes);
  let freshness = "fresh";
  if (connection.status === "disconnected") freshness = "disconnected";
  else if (connection.status === "connected" && pulse.observedAt < connection.changedAt) freshness = "awaiting-heartbeat";
  else if (now - pulse.observedAt > HEARTBEAT_TTL_MS) freshness = "expired";

  const run = {
    runId: binding.runId,
    runKey: binding.runKey,
    provider: binding.provider,
    tool: binding.tool,
    alias: binding.alias,
    sessionId: binding.sessionId,
    runner: binding.location,
    location: binding.location,
    status: pulse.status,
    connection: connection.status,
    phase: pulse.phase,
    freshness,
    observedAt: pulse.observedAt,
  };
  if (binding.registrationKey) run.registrationKey = binding.registrationKey;
  if (binding.parentRunKey && parentAlias) {
    run.parentRunKey = binding.parentRunKey;
    run.parentAlias = parentAlias;
  }
  return run;
}

function registeredActivity(state, task, now, plan) {
  const registry = state?.agentRegistry;
  const locations = registeredLocations(registry?.locations);
  const bindings = registeredBindings(registry?.registrations, task, now, locations);
  const aliases = parentAliases(bindings);
  const runs = bindings.map(binding => projectRegisteredRun(registry, binding, now,
    aliases.get(registrationIdentity(binding)))).filter(Boolean)
    .sort((a, b) => {
      const rank = run => run.freshness === "fresh" ? (run.status === "active" ? 0 : 1) : 2;
      return rank(a) - rank(b) ||
        compareText(a.provider, b.provider) || compareText(a.alias, b.alias) || compareText(a.runKey, b.runKey);
    });
  let kind = "unknown";
  if (runs.some(run => run.status === "active" && run.freshness === "fresh")) kind = "active";
  else if (runs.some(run => run.status === "waiting-approval" && run.freshness === "fresh")) kind = "approval";
  else if (runs.length) kind = "stale";
  else if (plan) kind = "waiting";
  return { kind, plan, runs };
}

/** Count the task once. Each open run keeps its own last accepted observation. */
export function activity(state, task, now) {
  if (!validId(task?.id) || !validTime(now)) return { kind: "unknown", plan: null, runs: [] };
  const plan = taskPlan(state, task, now);
  if (hasRegisteredNamespace(state)) return registeredActivity(state, task, now, plan);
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
  const result = { repositoryId: snapshot.repositoryId, pr: validId(snapshot.pr) ? snapshot.pr : null,
    status: CI_LABELS.has(snapshot.status) ? snapshot.status : "unknown", observedAt: snapshot.observedAt };
  if (Object.hasOwn(snapshot, "checkName") || Object.hasOwn(snapshot, "source")) {
    result.source = validId(snapshot.source) ? snapshot.source : "unknown";
    result.checkName = validId(snapshot.checkName) ? snapshot.checkName : "unknown";
  }
  return result;
}

/** Latest PR/CI history entry for this repository's task. */
export function review(state, task) {
  const snapshot = latestGithubSnapshot(state?.githubReviews, task, state?.now, record => validId(record.pr));
  if (!snapshot) return null;
  const ciStatus = CI_LABELS.has(snapshot.ciStatus) ? snapshot.ciStatus : "unknown";
  return { repositoryId: snapshot.repositoryId, pr: snapshot.pr, ciStatus,
    ci: CI_LABELS.get(ciStatus) ?? "CI 状態不明", observedAt: snapshot.observedAt };
}
