import assert from "node:assert/strict";
import test from "node:test";
import { reviewRoute } from "./review-route.mjs";
import { demoFrame, tasks } from "../demo.mjs";
import { readTask } from "./progress.mjs";
import { DEVICE, SIM } from "../simulation/fixtures.mjs";
import { createSession } from "../simulation/session.mjs";

function task(id) {
  const result = tasks.find(item => item.id === id);
  assert.ok(result, `missing map task ${id}`);
  return result;
}

function mappedReview(taskId) {
  const selected = task(taskId);
  return { task: selected, record: readTask(demoFrame(0), selected).review };
}

function ok(result) {
  assert.equal(result.ok, true, result.code ?? "expected accepted engine command");
  return result;
}

function denied(result, code) {
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
  return result;
}

function exercise(session) {
  const simRouteData = mappedReview(SIM.taskId);
  const deviceRouteData = mappedReview(DEVICE.taskId);
  const simRoute = reviewRoute(simRouteData.task, simRouteData.record);
  const deviceRoute = reviewRoute(deviceRouteData.task, deviceRouteData.record);

  assert.deepEqual(simRoute, {
    repositoryId: SIM.repositoryId, prNumber: SIM.prNumber, fixture: "sim",
  });
  assert.deepEqual(deviceRoute, {
    repositoryId: DEVICE.repositoryId, prNumber: DEVICE.prNumber, fixture: "device",
  });
  assert.equal(simRoute.prNumber, deviceRoute.prNumber);

  const targets = { sim: { ...SIM }, device: { ...DEVICE } };
  assert.equal(targets[simRoute.fixture].repositoryId, simRoute.repositoryId);
  assert.equal(targets[simRoute.fixture].prNumber, simRoute.prNumber);
  assert.equal(targets[deviceRoute.fixture].repositoryId, deviceRoute.repositoryId);
  assert.equal(targets[deviceRoute.fixture].prNumber, deviceRoute.prNumber);

  const start = ok(session.advanceTo(2));
  assert.equal(start.state.now, 2);
  assert.deepEqual(
    [start.state.tasks[SIM.taskId].runs.codex, start.state.tasks[SIM.taskId].runs.claude],
    ["ended", "missing"],
  );
  assert.deepEqual(start.state.tasks[SIM.taskId].outputs, { codex: false, claude: false });
  assert.equal(start.state.tasks[DEVICE.taskId].ci.status, "passed");

  // The map's Sim and Device #122 identities stay separate inside the engine.
  const deviceApproval = ok(session.dispatch({ type: "hub.approve", target: targets.device }));
  const deviceApprovalId = deviceApproval.event.data.id;
  const deviceGrant = ok(session.mock({
    type: "mockPolicy.grantMerge", target: targets.device, approvalId: deviceApprovalId,
  }));
  const devicePermissionId = deviceGrant.event.data.id;
  denied(session.dispatch({
    type: "hub.merge", target: targets.device,
    approvalId: "approval:999", permissionId: "permission:999",
  }), "APPROVAL_REQUIRED");

  const simFeedback = ok(session.dispatch({
    type: "hub.feedback", target: targets.sim, text: "Sim の表示を確認してください。",
  }));
  const deviceFeedback = ok(session.dispatch({
    type: "hub.feedback", target: targets.device, text: "Device の記録を確認してください。",
  }));
  const simFeedbackId = simFeedback.event.data.id;
  const deviceFeedbackId = deviceFeedback.event.data.id;
  const beforeSilent = session.frame();
  ok(session.deliver(simFeedbackId, "silent"));
  assert.deepEqual(session.frame(), beforeSilent);
  const receipt = ok(session.deliver(simFeedbackId, "ack"));
  assert.equal(receipt.event.type, "mockTransport.acknowledged");
  assert.equal(receipt.event.data.feedbackId, simFeedbackId);
  assert.deepEqual(receipt.state.feedback.find(item => item.id === simFeedbackId).target, SIM);
  assert.equal(receipt.state.feedback.find(item => item.id === simFeedbackId).delivery, "acknowledged");
  assert.equal(receipt.state.feedback.find(item => item.id === deviceFeedbackId).delivery, "pending");

  const oldApproval = ok(session.dispatch({ type: "hub.approve", target: targets.sim }));
  const oldApprovalId = oldApproval.event.data.id;
  denied(session.mock({
    type: "mockPolicy.grantMerge", target: targets.sim, approvalId: oldApprovalId,
  }), "CI_REQUIRED");
  ok(session.mock({ type: "mockCI.report", target: targets.sim, status: "passed" }));
  const oldGrant = ok(session.mock({
    type: "mockPolicy.grantMerge", target: targets.sim, approvalId: oldApprovalId,
  }));
  const oldPermissionId = oldGrant.event.data.id;

  // Even a successful Device CI and its permission cannot satisfy the Sim route.
  denied(session.dispatch({
    type: "hub.merge", target: targets.sim,
    approvalId: deviceApprovalId, permissionId: devicePermissionId,
  }), "APPROVAL_REQUIRED");
  denied(session.dispatch({
    type: "hub.merge", target: targets.sim,
    approvalId: oldApprovalId, permissionId: oldPermissionId,
  }), "JOIN_REQUIRED");

  denied(session.mock({
    type: "mockRuns.observe", target: targets.sim, agent: "gemini", status: "running",
  }), "JOIN_REQUIRED");
  denied(session.mock({ type: "mockWork.join", target: targets.sim }), "OUTPUTS_REQUIRED");
  ok(session.mock({ type: "mockWork.publish", target: targets.sim, agent: "codex" }));
  denied(session.mock({ type: "mockWork.join", target: targets.sim }), "OUTPUTS_REQUIRED");
  ok(session.mock({ type: "mockWork.publish", target: targets.sim, agent: "claude" }));
  const joined = ok(session.mock({ type: "mockWork.join", target: targets.sim }));
  assert.equal(joined.event.data.agent, "gemini");
  ok(session.mock({ type: "mockRuns.observe", target: targets.sim, agent: "gemini", status: "running" }));

  ok(session.dispatch({ type: "hub.requestChanges", target: targets.sim }));
  assert.equal(session.frame().state.tasks[SIM.taskId].approval, null);
  denied(session.dispatch({
    type: "hub.merge", target: targets.sim,
    approvalId: oldApprovalId, permissionId: oldPermissionId,
  }), "APPROVAL_REQUIRED");

  ok(session.mock({
    type: "mockReview.authorRevision", target: targets.sim,
    head: "mock-sim-pr-122-head-r2", base: SIM.base,
  }));
  const currentTarget = session.frame().state.tasks[SIM.taskId].target;
  assert.equal(currentTarget.revision, SIM.revision + 1);
  assert.notEqual(currentTarget.head, SIM.head);
  assert.equal(session.frame().state.tasks[SIM.taskId].joined, false);
  assert.deepEqual(session.frame().state.tasks[SIM.taskId].outputs, { codex: false, claude: false });
  assert.equal(session.frame().state.tasks[SIM.taskId].ci.status, "pending");
  denied(session.dispatch({ type: "hub.approve", target: targets.sim }), "STALE_TARGET");
  denied(session.dispatch({
    type: "hub.merge", target: targets.sim,
    approvalId: oldApprovalId, permissionId: oldPermissionId,
  }), "STALE_TARGET");
  denied(session.dispatch({ type: "hub.approve", target: currentTarget }), "REVIEW_REQUIRED");

  ok(session.dispatch({ type: "hub.requestReview", target: currentTarget }));
  const currentApproval = ok(session.dispatch({ type: "hub.approve", target: currentTarget }));
  const currentApprovalId = currentApproval.event.data.id;
  denied(session.mock({
    type: "mockPolicy.grantMerge", target: currentTarget, approvalId: currentApprovalId,
  }), "CI_REQUIRED");
  ok(session.mock({ type: "mockCI.report", target: currentTarget, status: "passed" }));
  denied(session.dispatch({
    type: "hub.merge", target: currentTarget,
    approvalId: currentApprovalId, permissionId: oldPermissionId,
  }), "PERMISSION_REQUIRED");
  const currentGrant = ok(session.mock({
    type: "mockPolicy.grantMerge", target: currentTarget, approvalId: currentApprovalId,
  }));
  const currentPermissionId = currentGrant.event.data.id;
  denied(session.dispatch({
    type: "hub.merge", target: currentTarget,
    approvalId: currentApprovalId, permissionId: currentPermissionId,
  }), "JOIN_REQUIRED");

  denied(session.mock({
    type: "mockRuns.observe", target: currentTarget, agent: "gemini", status: "running",
  }), "JOIN_REQUIRED");
  denied(session.mock({ type: "mockWork.join", target: currentTarget }), "OUTPUTS_REQUIRED");
  for (const agent of ["codex", "claude"]) {
    ok(session.mock({ type: "mockRuns.observe", target: currentTarget, agent, status: "running" }));
    ok(session.mock({ type: "mockWork.publish", target: currentTarget, agent }));
  }
  ok(session.mock({ type: "mockWork.join", target: currentTarget }));
  ok(session.mock({ type: "mockRuns.observe", target: currentTarget, agent: "gemini", status: "running" }));

  const merged = ok(session.dispatch({
    type: "hub.merge", target: currentTarget,
    approvalId: currentApprovalId, permissionId: currentPermissionId,
  }));
  assert.equal(merged.state.tasks[SIM.taskId].merged, true);
  assert.equal(merged.state.tasks[DEVICE.taskId].merged, false);
  assert.equal(merged.state.tasks[DEVICE.taskId].approval.id, deviceApprovalId);
  assert.equal(merged.state.tasks[DEVICE.taskId].permission.id, devicePermissionId);
  assert.equal(merged.state.feedback.find(item => item.id === deviceFeedbackId).delivery, "pending");
  assert.deepEqual(merged.state.feedback.find(item => item.id === simFeedbackId).target, SIM);
  return session.frame();
}

test("routes map PR identity by repository ID and exercises the synthetic review engine", () => {
  const sim = mappedReview(SIM.taskId);
  const device = mappedReview(DEVICE.taskId);
  const paper = mappedReview("task:viewer:paper:pr:126");
  const hub122 = mappedReview("HUB-025");
  const viewer122 = mappedReview("VIEW-012");

  assert.deepEqual(reviewRoute(sim.task, sim.record), {
    repositoryId: "repo:viewer:sim", prNumber: 122, fixture: "sim",
  });
  assert.deepEqual(reviewRoute(device.task, device.record), {
    repositoryId: "repo:viewer:device", prNumber: 122, fixture: "device",
  });
  assert.deepEqual(reviewRoute(paper.task, paper.record), {
    repositoryId: "repo:viewer:paper", prNumber: 126, fixture: null,
  });
  assert.deepEqual(reviewRoute(hub122.task, hub122.record), {
    repositoryId: "repo-hub", prNumber: 122, fixture: null,
  });
  assert.deepEqual(reviewRoute(viewer122.task, viewer122.record), {
    repositoryId: "repo-viewer", prNumber: 122, fixture: null,
  });
  assert.equal(sim.record.pr, device.record.pr);

  const noPr = mappedReview("HUB-028");
  assert.equal(noPr.record, null);
  assert.equal(reviewRoute(noPr.task, noPr.record), null);

  for (const malformed of [
    undefined, null, false, {}, { repositoryId: sim.task.repositoryId },
    { repositoryId: sim.task.repositoryId, pr: "122" },
    { repositoryId: sim.task.repositoryId, pr: "#0" },
    { repositoryId: sim.task.repositoryId, pr: "#01" },
    { repositoryId: sim.task.repositoryId, pr: "#122 extra" },
    { repositoryId: null, pr: "#122" },
  ]) assert.equal(reviewRoute(sim.task, malformed), null);
  assert.equal(reviewRoute(sim.task, { ...sim.record, repositoryId: DEVICE.repositoryId }), null);
  assert.equal(reviewRoute({ ...sim.task, repositoryId: null }, sim.record), null);

  const session = createSession();
  const firstPass = exercise(session);
  const atTip = session.frame();
  const beforeMerge = session.seek(atTip.length - 1);
  assert.equal(beforeMerge.state.tasks[SIM.taskId].merged, false);
  assert.equal(session.dispatch({ type: "hub.feedback", target: SIM, text: "rewound" }).code, "READ_ONLY");
  assert.deepEqual(session.seek(atTip.length).state, atTip.state);
  assert.equal(session.frame().state.tasks[SIM.taskId].merged, true);

  assert.equal(session.seek(0).state.now, 0);
  assert.equal(session.dispatch({ type: "hub.feedback", target: SIM, text: "rewound" }).code, "READ_ONLY");
  const reset = session.reset();
  assert.equal(reset.ok, true);
  assert.deepEqual(session.frame(), { state: reset.state, events: [], cursor: 0, length: 0 });
  const replay = exercise(session);
  assert.deepEqual(replay, firstPass);
});
