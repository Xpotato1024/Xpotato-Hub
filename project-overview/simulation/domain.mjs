import { DEVICE, SIM } from "./fixtures.mjs";

// Time is measured in whole seconds on the demo clock.
export const CI_TTL = 30;
export const PERMISSION_TTL = 10;
export const MAX_TIME = 1_000_000;

const targetKeys = ["taskId", "repositoryId", "prNumber", "head", "base", "revision"];
export const workflow = Object.freeze({
  branchAgents: Object.freeze(["codex", "claude"]),
  joinAgent: "gemini",
});
const { branchAgents, joinAgent } = workflow;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (object, key) => Object.hasOwn(object, key);
const exactKeys = (value, keys) => record(value) && Object.keys(value).length === keys.length &&
  keys.every(key => has(value, key));
const positive = value => Number.isSafeInteger(value) && value > 0;
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME;
const identifier = value => typeof value === "string" && /^[a-z0-9:-]{1,128}$/.test(value);
const ref = value => typeof value === "string" && /^mock-[a-z0-9-]{1,64}$/.test(value);
const typedId = (value, prefix) => typeof value === "string" && value.length <= 32 &&
  value.startsWith(prefix + ":") && /^[1-9]\d*$/.test(value.slice(prefix.length + 1));

function validTarget(target) {
  return exactKeys(target, targetKeys) && identifier(target.taskId) && identifier(target.repositoryId) &&
    positive(target.prNumber) && ref(target.head) && ref(target.base) && positive(target.revision);
}

function sameTarget(left, right) {
  return targetKeys.every(key => left[key] === right[key]);
}

// The synthetic Device fixture can explicitly report a revision without CI.
export function allowsNoCI(target) {
  return target.taskId === DEVICE.taskId && target.repositoryId === DEVICE.repositoryId &&
    target.prNumber === DEVICE.prNumber;
}

export function ciSatisfiesReview(task) {
  const ci = task.ci;
  if (!ci || !typedId(ci.id, "ci") || !time(ci.observedAt) ||
      !validTarget(ci.target) || !sameTarget(ci.target, task.target)) return false;
  return ci.status === "passed" ||
    (allowsNoCI(task.target) && ["notRequired", "skipped"].includes(ci.status));
}

function freshWork() {
  return {
    runs: { codex: "idle", claude: "idle", gemini: "idle" },
    outputs: { codex: false, claude: false },
    joined: false,
  };
}

function newTask(target, title) {
  return {
    title, target: { ...target }, ...freshWork(), review: "inReview", approval: null,
    ci: { status: "pending", observedAt: null, id: null }, permission: null, merged: false,
  };
}

export function initialState() {
  return {
    now: 0, seq: 0,
    tasks: {
      [SIM.taskId]: newTask(SIM, "シミュレーション結果の確認"),
      [DEVICE.taskId]: newTask(DEVICE, "装置の観測値の確認"),
    },
    feedback: [],
  };
}

// Each accepted event retains its command fields and any receipt IDs.
const contracts = {
  "clock.advance": ["clock.advanced", "to"],
  "hub.feedback": ["hub.feedbackRecorded", "target", "text"],
  "mockTransport.ack": ["mockTransport.acknowledged", "feedbackId"],
  "hub.requestChanges": ["hub.changesRequested", "target"],
  "mockReview.authorRevision": ["mockReview.revisionAuthored", "target", "head", "base"],
  "hub.requestReview": ["hub.reviewRequested", "target"],
  "hub.approve": ["hub.reviewApproved", "target"],
  "hub.approveAndPermitMerge": ["hub.reviewApprovedAndMergePermitted", "target"],
  "mockCI.report": ["mockCI.reported", "target", "status"],
  "mockRuns.observe": ["mockRuns.observed", "target", "agent", "status"],
  "mockWork.publish": ["mockWork.outputPublished", "target", "agent"],
  "mockWork.join": ["mockWork.joined", "target"],
  "mockPolicy.grantMerge": ["mockPolicy.mergeGranted", "target", "approvalId"],
  "hub.merge": ["hub.mergeSimulated", "target", "approvalId", "permissionId"],
};
const commandsByEvent = new Map(Object.entries(contracts).map(([command, [event]]) => [event, command]));
const receiptTypes = {
  "hub.feedback": "feedback", "hub.approve": "approval",
  "mockCI.report": "ci", "mockPolicy.grantMerge": "permission",
};

const validate = {
  "clock.advance": ({ to }) => time(to),
  "hub.feedback": ({ text }) => typeof text === "string" && text.length <= 2000 && text.trim().length > 0,
  "mockTransport.ack": ({ feedbackId }) => typedId(feedbackId, "feedback"),
  "mockReview.authorRevision": ({ head, base }) => ref(head) && ref(base),
  "mockCI.report": ({ status }) => ["pending", "passed", "failed", "unknown", "notRequired", "skipped"].includes(status),
  "mockRuns.observe": ({ agent, status }) => [...branchAgents, joinAgent].includes(agent) &&
    ["running", "ended", "missing"].includes(status),
  "mockWork.publish": ({ agent }) => branchAgents.includes(agent),
  "mockPolicy.grantMerge": ({ approvalId }) => typedId(approvalId, "approval"),
  "hub.merge": ({ approvalId, permissionId }) =>
    typedId(approvalId, "approval") && typedId(permissionId, "permission"),
};

function approvalGate(task, approvalId) {
  if (task.approval?.id !== approvalId) return "APPROVAL_REQUIRED";
  if (!ciSatisfiesReview(task)) return "CI_REQUIRED";
  return null;
}

function deniedReason(state, input, task) {
  switch (input.type) {
    case "clock.advance":
      return input.to < state.now ? "CLOCK_BACKWARD" : null;
    case "mockTransport.ack": {
      const feedback = state.feedback.find(item => item.id === input.feedbackId);
      if (!feedback) return "FEEDBACK_UNKNOWN";
      return feedback.delivery === "acknowledged" ? "ALREADY_ACKNOWLEDGED" : null;
    }
  }
  if (!task) return "TASK_UNKNOWN";
  if (!sameTarget(task.target, input.target)) return "STALE_TARGET";
  if (task.merged) return "ALREADY_MERGED";

  switch (input.type) {
    case "mockReview.authorRevision":
      return input.head === task.target.head && input.base === task.target.base ? "REVISION_UNCHANGED" : null;
    case "hub.requestChanges":
      return task.review === "changesRequested" ? "CHANGES_ALREADY_REQUESTED" : null;
    case "hub.requestReview":
      return task.review === "needsReview" ? null : "REVIEW_UNAVAILABLE";
    case "hub.approve":
    case "hub.approveAndPermitMerge": {
      const combined = input.type === "hub.approveAndPermitMerge";
      const canReapprove = combined && task.review === "approved" && !task.permission;
      if (task.review !== "inReview" && !canReapprove) return "REVIEW_REQUIRED";
      if (["failed", "stale"].includes(task.ci.status)) return "CI_UNHEALTHY";
      return combined && !ciSatisfiesReview(task) ? "CI_REQUIRED" : null;
    }
    case "mockCI.report":
      if (input.status !== "notRequired") return null;
      if (!allowsNoCI(task.target)) return "CI_REQUIRED";
      return task.ci.id === null ? null : "CI_ALREADY_OBSERVED";
    case "mockRuns.observe":
      if (input.agent === joinAgent && !task.joined) return "JOIN_REQUIRED";
      if (task.runs[input.agent] === "ended") return "RUN_ENDED";
      if (task.runs[input.agent] === "idle" && input.status !== "running") return "RUN_UNKNOWN";
      return null;
    case "mockWork.publish":
      if (task.runs[input.agent] === "idle") return "RUN_UNKNOWN";
      return task.outputs[input.agent] ? "OUTPUT_ALREADY_PUBLISHED" : null;
    case "mockWork.join":
      if (task.joined) return "ALREADY_JOINED";
      return branchAgents.every(agent => task.outputs[agent]) ? null : "OUTPUTS_REQUIRED";
    case "mockPolicy.grantMerge":
      return approvalGate(task, input.approvalId);
    case "hub.merge":
      return approvalGate(task, input.approvalId) ||
        (task.permission?.id !== input.permissionId || task.permission.ciId !== task.ci.id ? "PERMISSION_REQUIRED" : null) ||
        (task.joined ? null : "JOIN_REQUIRED");
    default:
      return null;
  }
}

function makeEvent(state, type, data, at = state.now) {
  return { seq: state.seq + 1, at, type, data };
}

/** Decide exactly one local fact, including a bounded diagnostic for a rejected command. */
export function decide(state, input) {
  const known = record(input) && typeof input.type === "string" && has(contracts, input.type);
  const action = known ? input.type : "unknown";
  const deny = code => {
    const data = { action, code };
    if (known && validTarget(input.target)) data.target = { ...input.target };
    return makeEvent(state, "sim.denied", data);
  };
  if (!known) return deny("UNKNOWN_COMMAND");
  const [eventType, ...fields] = contracts[action];
  if (!exactKeys(input, ["type", ...fields]) ||
      (fields.includes("target") && !validTarget(input.target)) ||
      (has(validate, action) && !validate[action](input))) return deny("INVALID_INPUT");
  const task = input.target && has(state.tasks, input.target.taskId) ? state.tasks[input.target.taskId] : null;
  const reason = deniedReason(state, input, task);
  if (reason) return deny(reason);
  const data = Object.fromEntries(fields.map(key => [key, key === "target" ? { ...input.target } : input[key]]));
  if (has(receiptTypes, action)) data.id = receiptTypes[action] + ":" + (state.seq + 1);
  if (action === "hub.approveAndPermitMerge") {
    data.approvalId = "approval:" + (state.seq + 1);
    data.permissionId = "permission:" + (state.seq + 1);
  }
  if (action === "mockWork.join") data.agent = joinAgent;
  return makeEvent(state, eventType, data, action === "clock.advance" ? input.to : state.now);
}

function invalidateApproval(task) {
  task.permission = null;
  task.approval = null;
  if (task.review === "approved") task.review = "needsReview";
}

function recordPermission(task, target, approvalId, id, at) {
  task.permission = { id, target, approvalId, ciId: task.ci.id, expiresAt: at + PERMISSION_TTL };
}

function advanceClock(state, to) {
  state.now = to;
  for (const task of Object.values(state.tasks)) {
    if (task.merged) continue;
    if (task.ci.status === "passed" && to - task.ci.observedAt >= CI_TTL) {
      task.ci.status = "stale";
      invalidateApproval(task);
    }
    if (task.permission && to >= task.permission.expiresAt) task.permission = null;
  }
}

// Events crossing the module boundary must match the same rules as newly decided events.
// Denials are inert audit records. They can only advance the sequence number.
function validEvent(state, event) {
  if (!exactKeys(event, ["seq", "at", "type", "data"]) || event.seq !== state.seq + 1 ||
      !time(event.at) || !record(event.data)) return false;
  const d = event.data;
  if (event.type === "sim.denied") {
    return event.at === state.now && exactKeys(d, has(d, "target") ? ["action", "code", "target"] : ["action", "code"]) &&
      typeof d.action === "string" && (d.action === "unknown" || has(contracts, d.action)) &&
      typeof d.code === "string" && /^[A-Z_]{1,48}$/.test(d.code) && (!has(d, "target") || validTarget(d.target));
  }
  const command = commandsByEvent.get(event.type);
  if (!command) return false;
  const [, ...fields] = contracts[command];
  const expectedFields = [...fields];
  if (has(receiptTypes, command)) expectedFields.push("id");
  if (command === "hub.approveAndPermitMerge") expectedFields.push("approvalId", "permissionId");
  if (command === "mockWork.join") expectedFields.push("agent");
  if (!exactKeys(d, expectedFields)) return false;
  const input = Object.fromEntries(fields.map(key => [key, d[key]]));
  const expected = decide(state, { ...input, type: command });
  return expected.type === event.type && expected.at === event.at &&
    expected.data.id === d.id && expected.data.agent === d.agent &&
    expected.data.approvalId === d.approvalId && expected.data.permissionId === d.permissionId;
}

/** Fold one checked fact. A malformed or out-of-order raw log raises TypeError before mutation. */
export function reduceEvent(previous, event) {
  if (!validEvent(previous, event)) throw new TypeError("INVALID_EVENT");
  const state = structuredClone(previous);
  const d = structuredClone(event.data);
  const task = d.target ? state.tasks[d.target.taskId] : null;
  state.seq = event.seq;
  switch (event.type) {
    case "clock.advanced":
      advanceClock(state, d.to);
      break;
    case "hub.feedbackRecorded":
      state.feedback.push({ ...d, delivery: "pending" });
      break;
    case "mockTransport.acknowledged":
      state.feedback.find(item => item.id === d.feedbackId).delivery = "acknowledged";
      break;
    case "hub.changesRequested":
      invalidateApproval(task);
      task.review = "changesRequested";
      break;
    case "mockReview.revisionAuthored":
      invalidateApproval(task);
      task.target = { ...d.target, head: d.head, base: d.base, revision: d.target.revision + 1 };
      Object.assign(task, freshWork());
      task.ci = { status: "pending", observedAt: null, id: null };
      task.review = "needsReview";
      break;
    case "hub.reviewRequested":
      task.review = "inReview";
      break;
    case "hub.reviewApproved":
      task.review = "approved";
      task.approval = { id: d.id, target: d.target };
      break;
    case "hub.reviewApprovedAndMergePermitted":
      task.review = "approved";
      task.approval = { id: d.approvalId, target: d.target };
      recordPermission(task, d.target, d.approvalId, d.permissionId, event.at);
      break;
    case "mockCI.reported":
      task.permission = null;
      task.ci = { id: d.id, target: d.target, status: d.status, observedAt: event.at };
      if (!ciSatisfiesReview(task)) invalidateApproval(task);
      break;
    case "mockRuns.observed":
      task.runs[d.agent] = d.status;
      break;
    case "mockWork.outputPublished":
      task.outputs[d.agent] = true;
      break;
    case "mockWork.joined":
      task.joined = true;
      break;
    case "mockPolicy.mergeGranted":
      recordPermission(task, d.target, d.approvalId, d.id, event.at);
      break;
    case "hub.mergeSimulated":
      task.merged = true;
      task.permission = null;
      break;
    case "sim.denied":
      break;
  }
  return state;
}
