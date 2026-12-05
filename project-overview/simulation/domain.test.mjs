import test from "node:test";
import assert from "node:assert/strict";
import { CI_TTL, PERMISSION_TTL, ciSatisfiesReview, decide, initialState, reduceEvent } from "./domain.mjs";
import { DEVICE, SIM } from "./fixtures.mjs";

function bench() {
  let state = initialState();
  const events = [];
  function apply(input) {
    const event = decide(state, input);
    state = reduceEvent(state, event);
    events.push(event);
    return event;
  }
  return {
    get state() { return state; },
    get sim() { return state.tasks[SIM.taskId]; },
    events,
    ok(type, data = {}) {
      const event = apply({ type, ...data });
      assert.notEqual(event.type, "sim.denied", JSON.stringify(event));
      return event.data;
    },
    denied(input, reason) {
      const before = state;
      const event = apply(input);
      assert.equal(event.type, "sim.denied");
      assert.equal(event.data.code, reason);
      assert.deepEqual(state, { ...before, seq: before.seq + 1 });
      return event;
    },
  };
}

function approveAndGrant(b, target = SIM) {
  const { id: approvalId } = b.ok("hub.approve", { target });
  b.ok("mockCI.report", { target, status: "passed" });
  const { id: permissionId } = b.ok("mockPolicy.grantMerge", { target, approvalId });
  return { approvalId, permissionId };
}

function join(b, target = SIM) {
  for (const agent of ["codex", "claude"]) {
    b.ok("mockRuns.observe", { target, agent, status: "running" });
    b.ok("mockWork.publish", { target, agent });
  }
  return b.ok("mockWork.join", { target });
}

test("both fork outputs are necessary for Gemini, independent of ended or missing runs", () => {
  const b = bench();
  const target = SIM;
  const missingJoin = { type: "mockWork.join", target };
  b.ok("mockRuns.observe", { target, agent: "codex", status: "running" });
  b.ok("mockRuns.observe", { target, agent: "claude", status: "running" });
  b.ok("mockRuns.observe", { target, agent: "codex", status: "ended" });
  b.ok("mockRuns.observe", { target, agent: "claude", status: "missing" });
  assert.deepEqual(b.sim.outputs, { codex: false, claude: false });
  assert.equal(b.sim.merged, false);
  b.denied(missingJoin, "OUTPUTS_REQUIRED");
  b.denied({ type: "mockRuns.observe", target, agent: "gemini", status: "running" }, "JOIN_REQUIRED");
  b.ok("mockWork.publish", { target, agent: "codex" });
  b.denied(missingJoin, "OUTPUTS_REQUIRED");
  b.ok("mockWork.publish", { target, agent: "claude" });
  assert.equal(b.ok("mockWork.join", { target }).agent, "gemini");
  b.ok("mockRuns.observe", { target, agent: "gemini", status: "running" });
  b.ok("mockRuns.observe", { target, agent: "gemini", status: "ended" });
  assert.equal(b.sim.joined, true);
  assert.equal(b.sim.merged, false);
});

test("a change request needs a mock revision and re-review, then a separate merge decision", () => {
  const b = bench();
  const obsolete = approveAndGrant(b);
  join(b);
  b.ok("hub.requestChanges", { target: SIM });
  assert.equal(b.sim.approval, null);
  b.denied({ type: "hub.merge", target: SIM, ...obsolete }, "APPROVAL_REQUIRED");
  b.denied({ type: "hub.approve", target: SIM }, "REVIEW_REQUIRED");
  b.denied({ type: "hub.requestReview", target: SIM }, "REVIEW_UNAVAILABLE");
  b.ok("mockReview.authorRevision", { target: SIM, head: "mock-edited-sim", base: SIM.base });
  const target = b.sim.target;
  assert.equal(target.revision, 2);
  assert.equal(b.sim.ci.status, "pending");
  assert.equal(b.sim.joined, false);
  b.denied({ type: "hub.merge", target: SIM, ...obsolete }, "STALE_TARGET");
  b.denied({ type: "hub.approve", target }, "REVIEW_REQUIRED");
  b.ok("hub.requestReview", { target });
  const { id: approvalId } = b.ok("hub.approve", { target });
  assert.deepEqual(b.sim.approval.target, target);
  assert.equal(b.sim.permission, null);
  b.denied({ type: "mockPolicy.grantMerge", target, approvalId }, "CI_REQUIRED");
  b.ok("mockCI.report", { target, status: "passed" });
  b.denied({ type: "hub.merge", target, approvalId, permissionId: obsolete.permissionId }, "PERMISSION_REQUIRED");
  const { id: permissionId } = b.ok("mockPolicy.grantMerge", { target, approvalId });
  const merge = { type: "hub.merge", target, approvalId, permissionId };
  b.denied(merge, "JOIN_REQUIRED");
  join(b, target);
  assert.equal(b.sim.merged, false);
  b.ok("hub.merge", { target, approvalId, permissionId });
  assert.equal(b.sim.merged, true);
  b.denied(merge, "ALREADY_MERGED");
  assert.deepEqual(b.events.reduce(reduceEvent, initialState()), b.state);
});

test("same PR numbers have separate tasks, output dependencies, reviews, CI and grants", () => {
  const b = bench();
  assert.equal(SIM.prNumber, DEVICE.prNumber);
  const sim = approveAndGrant(b);
  const device = approveAndGrant(b, DEVICE);
  join(b, DEVICE);
  b.denied({ type: "hub.merge", target: DEVICE, ...sim }, "APPROVAL_REQUIRED");
  b.denied({ type: "hub.merge", target: DEVICE, approvalId: device.approvalId,
    permissionId: sim.permissionId }, "PERMISSION_REQUIRED");
  b.denied({ type: "hub.merge", target: SIM, ...sim }, "JOIN_REQUIRED");
  b.ok("hub.merge", { target: DEVICE, ...device });
  assert.equal(b.sim.merged, false);
  assert.ok(b.state.tasks[DEVICE.taskId].merged);
  for (const mismatch of [
    { taskId: DEVICE.taskId }, { repositoryId: DEVICE.repositoryId }, { prNumber: 123 },
    { head: "mock-other" }, { base: "mock-moved" }, { revision: 2 },
  ]) {
    b.denied({ type: "mockCI.report", target: { ...SIM, ...mismatch }, status: "passed" }, "STALE_TARGET");
  }
});

test("a change to base alone invalidates approval, permission, CI and the revision's outputs", () => {
  const b = bench();
  const ids = approveAndGrant(b);
  join(b);
  b.ok("mockReview.authorRevision", { target: SIM, head: SIM.head, base: "mock-new-base" });
  const target = b.sim.target;
  assert.equal(target.head, SIM.head);
  assert.equal(target.revision, 2);
  assert.equal(b.sim.approval, null);
  assert.equal(b.sim.permission, null);
  assert.deepEqual(b.sim.outputs, { codex: false, claude: false });
  b.denied({ type: "hub.merge", target, ...ids }, "APPROVAL_REQUIRED");
  b.denied({ type: "mockCI.report", target: SIM, status: "passed" }, "STALE_TARGET");
});

test("permission expires at its exact deadline, then CI expiry invalidates approval", () => {
  const b = bench();
  const target = SIM;
  join(b);
  const ids = approveAndGrant(b);
  b.ok("clock.advance", { to: PERMISSION_TTL - 1 });
  assert.equal(b.sim.permission.id, ids.permissionId);
  b.ok("clock.advance", { to: PERMISSION_TTL });
  b.denied({ type: "hub.merge", target, ...ids }, "PERMISSION_REQUIRED");
  assert.ok(b.sim.approval);
  b.ok("clock.advance", { to: CI_TTL - 1 });
  const { id: permissionId } = b.ok("mockPolicy.grantMerge", { target, approvalId: ids.approvalId });
  b.ok("clock.advance", { to: CI_TTL });
  assert.equal(b.sim.ci.status, "stale");
  assert.equal(b.sim.approval, null);
  assert.equal(b.sim.permission, null);
  b.denied({ type: "hub.merge", target, approvalId: ids.approvalId, permissionId }, "APPROVAL_REQUIRED");
  b.ok("mockCI.report", { target, status: "passed" });
  b.denied({ type: "mockPolicy.grantMerge", target, approvalId: ids.approvalId }, "APPROVAL_REQUIRED");
});

test("a new green CI observation replaces the grant, a restart or failure also revokes approval", () => {
  for (const status of ["pending", "failed"]) {
    const b = bench();
    const ids = approveAndGrant(b);
    join(b);
    b.ok("mockCI.report", { target: SIM, status: "passed" });
    b.denied({ type: "hub.merge", target: SIM, ...ids }, "PERMISSION_REQUIRED");
    assert.equal(b.sim.approval.id, ids.approvalId);
    b.ok("mockCI.report", { target: SIM, status });
    assert.equal(b.sim.approval, null);
    b.denied({ type: "mockPolicy.grantMerge", target: SIM, approvalId: ids.approvalId }, "APPROVAL_REQUIRED");
  }
});

test("missing, pending and unknown CI block integrated approval even for optional fixtures", () => {
  for (const target of [SIM, DEVICE]) {
    const b = bench();
    const blocked = () => {
      assert.equal(ciSatisfiesReview(b.state.tasks[target.taskId]), false);
      b.denied({ type: "hub.approveAndPermitMerge", target }, "CI_REQUIRED");
    };
    blocked();
    for (const status of ["pending", "unknown"]) {
      b.ok("mockCI.report", { target, status });
      blocked();
    }
  }
});

test("required CI cannot be waived or satisfied by a skipped observation", () => {
  const b = bench();
  const command = { type: "mockCI.report", target: SIM, status: "notRequired" };
  b.denied(command, "CI_REQUIRED");
  const state = b.state;
  assert.throws(() => reduceEvent(state, {
    seq: state.seq + 1, at: state.now, type: "mockCI.reported",
    data: { target: SIM, status: "notRequired", id: `ci:${state.seq + 1}` },
  }), /INVALID_EVENT/);
  b.ok("mockCI.report", { target: SIM, status: "skipped" });
  assert.equal(b.sim.ci.status, "skipped");
  assert.equal(ciSatisfiesReview(b.sim), false);
  b.denied({ type: "hub.approveAndPermitMerge", target: SIM }, "CI_REQUIRED");
});

test("Device accepts explicit no-CI and skipped receipts with the same permission and join gates", () => {
  for (const status of ["notRequired", "skipped"]) {
    const b = bench();
    const target = DEVICE;
    const ci = b.ok("mockCI.report", { target, status });
    const task = b.state.tasks[target.taskId];
    assert.deepEqual(task.ci, { id: ci.id, target, status, observedAt: 0 });
    assert.equal(ciSatisfiesReview(task), true);
    assert.equal(ciSatisfiesReview({ ...task, ci: undefined }), false);
    assert.equal(ciSatisfiesReview({ ...task, ci: { ...task.ci, target: { ...target, base: "mock-other-base" } } }), false);
    const { id: approvalId } = b.ok("hub.approve", { target });
    b.denied({ type: "hub.merge", target, approvalId, permissionId: "permission:999" }, "PERMISSION_REQUIRED");
    const { id: permissionId } = b.ok("mockPolicy.grantMerge", { target, approvalId });
    const merge = { type: "hub.merge", target, approvalId, permissionId };
    assert.equal(b.state.tasks[target.taskId].permission.ciId, ci.id);
    b.denied(merge, "JOIN_REQUIRED");
    join(b, target);
    b.ok(merge.type, { target, approvalId, permissionId });
    assert.deepEqual(b.events.reduce(reduceEvent, initialState()), b.state);
  }
});

test("a Device waiver cannot replace a CI observation or carry over to a new revision", () => {
  for (const status of ["pending", "unknown", "failed", "passed"]) {
    const b = bench();
    b.ok("mockCI.report", { target: DEVICE, status });
    if (status === "passed") b.ok("clock.advance", { to: CI_TTL });
    b.denied({ type: "mockCI.report", target: DEVICE, status: "notRequired" }, "CI_ALREADY_OBSERVED");
  }
  const b = bench();
  const old = { type: "mockCI.report", target: DEVICE, status: "notRequired" };
  b.ok(old.type, { target: old.target, status: old.status });
  b.ok("hub.approveAndPermitMerge", { target: DEVICE });
  b.ok("mockReview.authorRevision", { target: DEVICE, head: DEVICE.head, base: "mock-device-new-base" });
  const task = b.state.tasks[DEVICE.taskId];
  assert.equal(task.permission, null);
  assert.equal(ciSatisfiesReview(task), false);
  assert.throws(() => reduceEvent(b.state, {
    seq: b.state.seq + 1, at: b.state.now, type: "mockCI.reported",
    data: { target: DEVICE, status: "notRequired", id: `ci:${b.state.seq + 1}` },
  }), /INVALID_EVENT/);
  b.denied(old, "STALE_TARGET");
  b.ok("hub.requestReview", { target: task.target });
  b.denied({ type: "hub.approveAndPermitMerge", target: task.target }, "CI_REQUIRED");
  const ci = b.ok("mockCI.report", { target: task.target, status: "notRequired" });
  b.ok("hub.approveAndPermitMerge", { target: task.target });
  assert.equal(b.state.tasks[DEVICE.taskId].permission.ciId, ci.id);
  b.ok("mockCI.report", { target: task.target, status: "failed" });
  assert.equal(b.state.tasks[DEVICE.taskId].approval, null);
  assert.equal(b.state.tasks[DEVICE.taskId].permission, null);
  b.denied({ type: "hub.approveAndPermitMerge", target: task.target }, "REVIEW_REQUIRED");
  assert.deepEqual(b.events.reduce(reduceEvent, initialState()), b.state);
});

test("combined approval and permission are replayed as one strictly validated fact", () => {
  const b = bench();
  const command = { type: "hub.approveAndPermitMerge", target: SIM };
  b.denied(command, "CI_REQUIRED");
  const ci = b.ok("mockCI.report", { target: SIM, status: "passed" });
  const previous = b.state;
  const { approvalId, permissionId } = b.ok(command.type, { target: SIM });
  const event = b.events.at(-1);
  assert.equal(event.type, "hub.reviewApprovedAndMergePermitted");
  assert.equal(approvalId, `approval:${event.seq}`);
  assert.equal(permissionId, `permission:${event.seq}`);
  assert.deepEqual(b.sim.approval, { id: approvalId, target: SIM });
  assert.deepEqual(b.sim.permission, {
    id: permissionId, target: SIM, approvalId, ciId: ci.id, expiresAt: event.at + PERMISSION_TTL,
  });
  assert.equal(b.sim.merged, false);
  for (const data of [
    { target: SIM, approvalId },
    { ...event.data, approvalId: permissionId },
    { ...event.data, permissionId: `permission:${event.seq + 1}` },
    { ...event.data, id: permissionId },
  ]) assert.throws(() => reduceEvent(previous, { ...event, data }), /INVALID_EVENT/);
  b.denied(command, "REVIEW_REQUIRED");
  b.denied({ type: "hub.merge", target: SIM, approvalId, permissionId }, "JOIN_REQUIRED");
  b.ok("clock.advance", { to: PERMISSION_TTL });
  assert.equal(b.sim.permission, null);
  assert.equal(b.sim.approval.id, approvalId);
  const renewed = b.ok(command.type, { target: SIM });
  assert.notEqual(renewed.approvalId, approvalId);
  assert.notEqual(renewed.permissionId, permissionId);
  assert.deepEqual(b.events.reduce(reduceEvent, initialState()), b.state);
});

test("feedback preserves literal text, original target and distinct acknowledgment receipts", () => {
  const b = bench();
  const text = "  計測単位を確認\n<表1>  ";
  const first = b.ok("hub.feedback", { target: SIM, text });
  const second = b.ok("hub.feedback", { target: DEVICE, text });
  b.ok("mockReview.authorRevision", { target: SIM, head: "mock-edited", base: SIM.base });
  b.ok("mockTransport.ack", { feedbackId: first.id });
  assert.deepEqual(b.state.feedback, [
    { ...first, text, delivery: "acknowledged" }, { ...second, text, delivery: "pending" },
  ]);
  assert.equal(b.events[0].data.text, text);
  b.denied({ type: "mockTransport.ack", feedbackId: first.id }, "ALREADY_ACKNOWLEDGED");
  b.denied({ type: "mockTransport.ack", feedbackId: "feedback:999" }, "FEEDBACK_UNKNOWN");
});

test("typed commands fail gracefully and invalid raw events cannot change a snapshot", () => {
  const b = bench();
  for (const input of [null, true, [], { type: "constructor" }, { type: "mockCI.other" }]) {
    b.denied(input, "UNKNOWN_COMMAND");
  }
  for (const input of [
    { type: "hub.approve", target: { ...SIM, prNumber: "122" } },
    { type: "hub.approve", target: { ...SIM, extra: 0 } },
    { type: "hub.approve", target: SIM, approved: true },
    { type: "hub.feedback", target: SIM, text: "   " },
    { type: "hub.feedback", target: SIM, text: "a".repeat(2001) },
    { type: "mockCI.report", target: SIM, status: true },
    { type: "mockRuns.observe", target: SIM, agent: "codex", status: "completed" },
    { type: "clock.advance", to: -1 },
  ]) b.denied(input, "INVALID_INPUT");
  const state = initialState();
  const input = { type: "hub.feedback", target: { ...SIM }, text: "確認用" };
  const event = decide(state, input);
  input.target.head = "mock-mutated";
  assert.deepEqual(event.data.target, SIM);
  const next = reduceEvent(state, event);
  for (const bad of [null, { ...event, seq: 9 }, { ...event, at: 1 },
    { ...event, data: { ...event.data, id: "feedback:888" } },
    { seq: 1, at: 0, type: "hub.mergeSimulated", data: { target: SIM, approvalId: "approval:2", permissionId: "permission:3" } },
  ]) assert.throws(() => reduceEvent(state, bad), /INVALID_EVENT/);
  event.data.text = "別の表示";
  assert.equal(next.feedback[0].text, "確認用");
  assert.deepEqual(state, initialState());
});
