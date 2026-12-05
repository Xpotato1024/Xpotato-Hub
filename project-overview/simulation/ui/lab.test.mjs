import assert from "node:assert/strict";
import test from "node:test";
import { DEVICE, SIM } from "../fixtures.mjs";
import { CI_TTL, PERMISSION_TTL, initialState } from "../domain.mjs";
import { createSession } from "../session.mjs";
import { mountReviewLab } from "./lab.mjs";
import {
  assertActionButtons,
  clickAction,
  createHost,
  descendants,
  findAction,
  findAncestorTag,
  findAnyAction,
  findField,
  findTag,
} from "./fake-dom.mjs";

const revise = (session, target = SIM, head = "mock-sim-review-r2") => session.mock({
  type: "mockReview.authorRevision",
  target: { ...target },
  head,
  base: target.base,
});

function emitted(frame, type) {
  return frame.events.filter(event => event.type === type);
}

function agentGate(host, agent) {
  return descendants(host).find(element => element.dataset.agentGate === agent) ?? null;
}

function gateAction(gate, action) {
  return descendants(gate).find(element => element.dataset.action === action) ?? null;
}

test("failed CI stays associated with the approval control when a separate feedback receipt is announced", () => {
  const { host, doc } = createHost();
  const session = createSession();
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId, fixedTask: true });
  const associated = action => {
    const id = findAnyAction(host, action).attributes.get("aria-describedby");
    const paragraph = descendants(host).find(el => el.id === id);
    assert.ok(paragraph?.closest("[data-action-status]"));
    assert.equal(findAncestorTag(paragraph, "details"), null);
    return paragraph.textContent;
  };
  findAncestorTag(findAnyAction(host, "ci-fail"), "details").open = true;
  clickAction(host, "ci-fail");
  const blocker = associated("approve");
  assert.match(blocker, /承認には CI の条件を満たす必要/);
  assert.equal(findAction(host, "approve").disabled, true);
  const beforeApproval = session.frame();
  findAction(host, "approve").click();
  assert.deepEqual(session.frame(), beforeApproval);
  assert.equal(beforeApproval.state.tasks[SIM.taskId].permission, null);
  assert.match(associated("join"), /Codex.*Claude/);
  assert.ok(associated("merge"));
  assert.equal(findField(host, "feedback"), null);
  assert.equal(findAction(host, "return").textContent, "差し戻す");
  assert.equal(findAction(host, "approve").textContent, "承認してマージを許可");
  assert.doesNotMatch(host.textContent, /この版の判定/);
  assert.match(associated("return"), /差し戻し理由/);
  clickAction(host, "return");
  let editor = findField(host, "feedback");
  assert.equal(doc.activeElement, editor);
  assert.equal(findAction(host, "submit-return").disabled, true);
  editor.value = "単位を付ける";
  editor.dispatchEvent(new Event("input"));
  editor.setSelectionRange(1, 3, "forward");
  lab.refresh();
  editor = findField(host, "feedback");
  assert.equal(doc.activeElement, editor);
  assert.equal(editor.value, "単位を付ける");
  assert.deepEqual([editor.selectionStart, editor.selectionEnd], [1, 3]);
  clickAction(host, "submit-return");
  const frame = session.frame();
  assert.equal(frame.state.tasks[SIM.taskId].review, "changesRequested");
  assert.equal(frame.state.tasks[SIM.taskId].ci.status, "failed");
  assert.equal(frame.state.tasks[SIM.taskId].approval, null);
  assert.deepEqual(frame.events.slice(-2).map(event => event.type), ["hub.feedbackRecorded", "hub.changesRequested"]);
  assert.deepEqual(frame.state.feedback.map(({ target, text, delivery }) => ({ target, text, delivery })),
    [{ target: SIM, text: "単位を付ける", delivery: "pending" }]);
  assert.equal(findField(host, "feedback"), null);
  assert.equal(findAction(host, "approve").disabled, true);
  assert.equal(associated("approve"), blocker);
  const notice = descendants(host).find(el => el.attributes.get("role") === "status");
  assert.equal(notice.attributes.get("aria-live"), "polite");
  assert.ok(notice.textContent && !notice.closest("[data-action-status]"));
  assert.notEqual(doc.activeElement, notice);
  lab.unmount();
});

test("fixed review orders CI, changes and decision while pending CI leaves inspection and return available", () => {
  const { host } = createHost();
  const session = createSession();
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId, fixedTask: true });
  const flow = findTag(host, "ol").find(el => el.className === "lab-review-flow");
  const [ci, changes, decision] = flow.children;
  assert.equal(flow.children.length, 3);
  assert.match(changes.textContent, /今回の変更.*確認用の抜粋.*このタスクの経緯/);
  assert.ok(descendants(decision).includes(findAction(host, "approve")));
  assert.equal(findAction(host, "approve").disabled, true);
  assert.equal(findAction(host, "return").disabled, false);
  assert.equal(findAnyAction(host, "ci-none"), null);
  const progress = () => descendants(host).find(el => el.dataset.ciState);
  assert.equal(progress().dataset.ciState, "pending");
  assert.equal(progress().textContent, "CI 待機中");
  assert.ok(descendants(ci).includes(progress()));
  assert.equal(progress().children[0].attributes.get("aria-hidden"), "true");
  const details = findAncestorTag(findAnyAction(host, "ci-pass"), "details");
  details.open = true;
  clickAction(host, "ci-pass");
  assert.equal(progress().dataset.ciState, "passed");
  assert.equal(progress().textContent, "CI 成功");
  assert.equal(findAction(host, "approve").disabled, false);
  clickAction(host, "expire");
  assert.equal(progress().dataset.ciState, "stale");
  assert.equal(progress().textContent, "CI 期限切れ");
  assert.equal(findAction(host, "approve").disabled, true);
  lab.unmount();
});

test("fixed review displays explicit Device no-CI and distinguishes required CI skip", () => {
  const { host } = createHost();
  const session = createSession();
  let lab = mountReviewLab(host, { session, taskId: DEVICE.taskId, fixedTask: true });
  assert.equal(findAction(host, "approve").disabled, true);
  findAncestorTag(findAnyAction(host, "ci-none"), "details").open = true;
  clickAction(host, "ci-none");
  const progress = () => descendants(host).find(el => el.dataset.ciState);
  assert.equal(progress().dataset.ciState, "notRequired");
  assert.equal(progress().textContent, "CI なし");
  assert.equal(findAction(host, "approve").disabled, false);
  clickAction(host, "approve");
  const device = session.frame().state.tasks[DEVICE.taskId];
  assert.deepEqual(device.ci.target, DEVICE);
  assert.equal(device.permission.ciId, device.ci.id);
  assert.equal(findAnyAction(host, "merge").disabled, true);
  lab.unmount();

  session.mock({ type: "mockCI.report", target: SIM, status: "skipped" });
  lab = mountReviewLab(host, { session, taskId: SIM.taskId, fixedTask: true });
  assert.equal(progress().dataset.ciState, "skipped");
  assert.equal(progress().textContent, "CI スキップ（CI 必須）");
  assert.equal(findAction(host, "approve").disabled, true);
  assert.equal(findAction(host, "return").disabled, false);
  lab.unmount();
});

test("one fixed-task approval click records both receipts and keeps mock merge separate", () => {
  const { host } = createHost();
  const session = createSession();
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId, fixedTask: true });
  assert.equal(findAction(host, "approve").disabled, true);
  findAncestorTag(findAnyAction(host, "ci-pass"), "details").open = true;
  clickAction(host, "ci-pass");
  const beforeApproval = session.frame();
  assert.equal(findAction(host, "approve").textContent, "承認してマージを許可");
  clickAction(host, "approve");

  let frame = session.frame();
  const first = frame.events.at(-1);
  const task = frame.state.tasks[SIM.taskId];
  assert.equal(frame.length, beforeApproval.length + 1);
  assert.equal(first.type, "hub.reviewApprovedAndMergePermitted");
  assert.deepEqual(first.data, { target: SIM, approvalId: `approval:${first.seq}`, permissionId: `permission:${first.seq}` });
  assert.deepEqual(task.approval, { id: first.data.approvalId, target: SIM });
  assert.deepEqual(task.permission, {
    id: first.data.permissionId, target: SIM, approvalId: task.approval.id,
    ciId: task.ci.id, expiresAt: first.at + PERMISSION_TTL,
  });
  assert.equal(task.merged, false);
  assert.equal(emitted(frame, "hub.mergeSimulated").length, 0);
  assert.equal(findAnyAction(host, "merge").disabled, true, "permission alone cannot pass the join gate");
  assert.ok(!findAnyAction(host, "permit"));
  assert.match(host.textContent, /秒まで有効/);

  clickAction(host, "ci-pass");
  frame = session.frame();
  assert.equal(frame.state.tasks[SIM.taskId].approval.id, first.data.approvalId);
  assert.equal(frame.state.tasks[SIM.taskId].permission, null);
  assert.doesNotMatch(host.textContent, /秒まで有効|別の許可が必要/);
  assert.equal(findAction(host, "approve").disabled, false);
  clickAction(host, "approve");
  frame = session.frame();
  assert.notEqual(frame.state.tasks[SIM.taskId].approval.id, first.data.approvalId);
  assert.notEqual(frame.state.tasks[SIM.taskId].permission.id, first.data.permissionId);
  assert.equal(frame.state.tasks[SIM.taskId].permission.ciId, frame.state.tasks[SIM.taskId].ci.id);

  clickAction(host, "expire");
  const stale = session.frame();
  assert.equal(stale.state.tasks[SIM.taskId].ci.status, "stale");
  assert.equal(stale.state.tasks[SIM.taskId].review, "needsReview");
  assert.equal(stale.state.tasks[SIM.taskId].approval, null);
  assert.equal(stale.state.tasks[SIM.taskId].permission, null);
  assert.equal(findAction(host, "approve").disabled, true);
  findAction(host, "approve").click();
  assert.deepEqual(session.frame(), stale);
  clickAction(host, "ci-pass");
  assert.equal(findAction(host, "approve").disabled, true);
  clickAction(host, "review");
  clickAction(host, "approve");
  assert.equal(session.frame().events.at(-1).type, "hub.reviewApprovedAndMergePermitted");
  assert.ok(session.frame().state.tasks[SIM.taskId].permission);
  assert.equal(session.frame().state.tasks[SIM.taskId].merged, false);
  assert.ok(!findAnyAction(host, "permit"));
  lab.unmount();
});

test("fixed-task return reuses recorded feedback and presents its actual delivery state", () => {
  const { host } = createHost();
  const session = createSession();
  const recorded = session.dispatch({ type: "hub.feedback", target: SIM, text: "既存の修正意見" });
  assert.equal(recorded.ok, true);
  assert.equal(session.deliver(recorded.event.data.id, "ack").ok, true);
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId, fixedTask: true });

  clickAction(host, "return");
  assert.equal(findField(host, "feedback"), null);
  assert.match(host.textContent, /既存の修正意見/);
  assert.match(host.textContent, /模擬受領済み/);
  clickAction(host, "submit-return");
  const frame = session.frame();
  assert.equal(frame.state.feedback.length, 1);
  assert.equal(frame.state.feedback[0].delivery, "acknowledged");
  assert.deepEqual(emitted(frame, "hub.changesRequested").map(event => event.data.target), [SIM]);
  assert.match(host.textContent, /差し戻しを記録しました/);
  lab.unmount();
});

test("fixed-task return reports a stale submission without claiming success", () => {
  const { host } = createHost();
  const session = createSession();
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId, fixedTask: true });
  clickAction(host, "return");
  const field = findField(host, "feedback");
  field.value = "対象の単位を明示してください";
  field.dispatchEvent(new Event("input"));
  assert.equal(revise(session).ok, true);
  clickAction(host, "submit-return");
  const frame = session.frame();
  assert.equal(frame.state.feedback.length, 0);
  assert.equal(emitted(frame, "hub.changesRequested").length, 0);
  assert.equal(emitted(frame, "sim.denied").at(-1).data.code, "STALE_TARGET");
  assert.doesNotMatch(host.textContent, /差し戻しを記録しました/);
  assert.equal(findAction(host, "approve").disabled, true);
  assert.ok(findAction(host, "refresh"));
  lab.unmount();
});

test("editing survives map refresh and IME composition; only bounded nonblank feedback can be sent", async () => {
  const { doc, host } = createHost();
  const session = createSession();
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId });
  let editor = findField(host, "feedback");
  editor.focus();
  editor.dispatchEvent(new Event("compositionstart"));
  editor.value = "単位を付ける";
  editor.setSelectionRange(2, 4, "forward");
  session.advanceTo(1);
  lab.refresh();
  assert.equal(findField(host, "feedback"), editor);
  editor.dispatchEvent(new Event("compositionend"));
  await Promise.resolve();
  editor = findField(host, "feedback");
  assert.equal(doc.activeElement, editor);
  assert.equal(editor.value, "単位を付ける");
  assert.deepEqual([editor.selectionStart, editor.selectionEnd, editor.selectionDirection], [2, 4, "forward"]);

  assert.equal(editor.maxLength, 2000);
  for (const text of ["　 ", "字".repeat(2001), "字".repeat(2000)]) {
    editor.value = text;
    editor.dispatchEvent(new Event("input"));
    assert.equal(findAction(host, "send").disabled, text.length !== 2000);
  }
  clickAction(host, "send");
  assert.match(host.textContent, /送信直後 · 未達/);
  clickAction(host, "silent");
  assert.match(host.textContent, /応答なし · 未達/);
  clickAction(host, "ack");
  assert.match(host.textContent, /模擬受領済み/);
  assert.doesNotMatch(host.textContent, /送信直後 · 未達|応答なし · 未達/);
  assert.equal(session.frame().state.feedback[0].text, "字".repeat(2000));
  lab.unmount();
});

test("guided choice, bounded feedback delivery, requested changes, revision and explicit refresh", () => {
  const { host } = createHost();
  const session = createSession();
  const lab = mountReviewLab(host, { session });

  assert.ok(findAction(host, "choose-sim"));
  assert.ok(findAction(host, "choose-device"));
  assert.equal(findTag(host, "details").length, 0);
  assertActionButtons(host);

  clickAction(host, "choose-sim");
  assert.ok(findTag(host, "details").length > 0, "selected task exposes native details panels");
  assert.ok(findTag(host, "details").every(panel => typeof panel.open === "boolean"));
  assert.ok(!findTag(host, "ol").some(el => el.className === "lab-review-flow"));
  const field = findField(host, "feedback");
  assert.ok(field);
  assert.equal(field.tagName, "TEXTAREA");
  assert.ok(field.value.length > 0 && field.value.length <= 2000, "feedback starts prefilled and bounded");

  field.value = "Please keep the existing note attached to revision one.";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  clickAction(host, "send");
  let frame = session.frame();
  assert.equal(frame.state.feedback.length, 1);
  assert.equal(frame.state.feedback[0].text, field.value);
  assert.equal(frame.state.feedback[0].target.taskId, SIM.taskId);
  assert.equal(frame.state.feedback[0].target.revision, 1);
  assert.equal(frame.state.feedback[0].delivery, "pending");
  assert.equal(emitted(frame, "hub.feedbackRecorded").length, 1);

  const beforeSilent = session.frame();
  clickAction(host, "silent");
  assert.deepEqual(session.frame(), beforeSilent, "silent delivery records no acknowledgement event");
  assert.equal(session.frame().state.feedback[0].delivery, "pending");

  clickAction(host, "ack");
  frame = session.frame();
  assert.equal(frame.state.feedback[0].delivery, "acknowledged");
  assert.equal(emitted(frame, "mockTransport.acknowledged").length, 1);
  assert.equal(frame.events.at(-1).data.feedbackId, frame.state.feedback[0].id);

  clickAction(host, "changes");
  frame = session.frame();
  assert.equal(emitted(frame, "hub.changesRequested").length, 1);
  assert.deepEqual(emitted(frame, "hub.changesRequested")[0].data.target, SIM);
  clickAction(host, "revise");

  frame = session.frame();
  const authored = emitted(frame, "mockReview.revisionAuthored");
  assert.equal(authored.length, 1);
  assert.deepEqual(authored[0].data.target, SIM, "revision is authored against the displayed r1 target");
  assert.equal(frame.state.tasks[SIM.taskId].target.revision, 2);
  assert.equal(frame.state.tasks[SIM.taskId].review, "needsReview");
  assert.equal(frame.state.feedback[0].target.revision, 1, "the old review record remains pinned");

  const staleApprove = findAction(host, "approve");
  assert.ok(staleApprove, "stale approval remains visible as a disabled control");
  assert.equal(staleApprove.disabled, true);
  const beforeStaleClick = session.frame();
  staleApprove.click();
  assert.deepEqual(session.frame(), beforeStaleClick, "native disabled click cannot approve a stale target");

  clickAction(host, "refresh");
  clickAction(host, "review");
  clickAction(host, "ci-pass");
  clickAction(host, "approve");
  frame = session.frame();
  const current = frame.state.tasks[SIM.taskId].target;
  const approval = emitted(frame, "hub.reviewApproved").at(-1);
  assert.deepEqual(approval.data.target, current, "approval captures the refreshed exact head and revision");
  assert.equal(current.revision, 2);
  assert.equal(frame.state.tasks[SIM.taskId].approval.target.head, current.head);

  assertActionButtons(host);
  const beforeSelection = session.frame();
  assert.equal(lab.selectTask(DEVICE.taskId), true);
  assert.deepEqual(session.frame(), beforeSelection, "selecting the other task is a view-only action");
  assert.equal(lab.selectTask("unknown-task"), false);
  lab.unmount();
  assert.equal(host.children.length, 0);
});

test("an external session revision between render and click is rejected until the latest revision is opened", () => {
  const { host } = createHost();
  const session = createSession();
  assert.equal(session.mock({ type: "mockCI.report", target: { ...SIM }, status: "passed" }).ok, true);
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId });
  const renderedApprove = findAction(host, "approve");
  assert.ok(renderedApprove);
  assert.equal(renderedApprove.disabled, false);

  assert.equal(revise(session, SIM, "mock-sim-external-r2").ok, true);
  renderedApprove.click();
  let frame = session.frame();
  assert.equal(frame.state.tasks[SIM.taskId].target.revision, 2);
  assert.equal(frame.state.tasks[SIM.taskId].approval, null);
  assert.equal(emitted(frame, "hub.reviewApproved").length, 0);
  assert.equal(emitted(frame, "sim.denied").at(-1).data.code, "STALE_TARGET");
  assert.equal(findAction(host, "approve").disabled, true);

  lab.refresh();
  assert.equal(findAction(host, "approve").disabled, true, "host refresh re-renders while keeping the displayed revision pinned");
  clickAction(host, "refresh");
  clickAction(host, "review");
  clickAction(host, "ci-pass");
  clickAction(host, "approve");

  frame = session.frame();
  assert.deepEqual(emitted(frame, "hub.reviewApproved").at(-1).data.target,
    frame.state.tasks[SIM.taskId].target);
  assert.equal(frame.state.tasks[SIM.taskId].target.head, "mock-sim-external-r2");
  lab.unmount();
});

test("Device CI expiry clears the exact approval; refreshed CI, prepared join and permit gate merge", () => {
  const { host } = createHost();
  const session = createSession();
  session.advanceTo(2);
  const lab = mountReviewLab(host, { session, taskId: DEVICE.taskId });
  const deviceBefore = session.frame().state.tasks[DEVICE.taskId];
  assert.equal(deviceBefore.ci.status, "passed", "the fixture CI belongs to Device #122");
  assert.equal(session.frame().state.tasks[SIM.taskId].ci.status, "pending");

  const ciDetails = findTag(host, "details").find(panel => panel.children[0]?.textContent.includes("CI"));
  assert.ok(ciDetails, "CI controls live in a native details panel");
  const priorOpen = ciDetails.open;
  ciDetails.open = !priorOpen;
  lab.refresh();
  const refreshedCiDetails = findTag(host, "details").find(panel => panel.children[0]?.textContent.includes("CI"));
  assert.equal(refreshedCiDetails.open, !priorOpen, "native details open state survives a render");

  let frame = session.frame();
  clickAction(host, "ci-fail");
  frame = session.frame();
  assert.equal(frame.state.tasks[DEVICE.taskId].ci.status, "failed");
  assert.equal(emitted(frame, "mockCI.reported").at(-1).data.target.taskId, DEVICE.taskId);
  assert.equal(findAction(host, "approve").disabled, true, "failed CI blocks approval");
  clickAction(host, "ci-pass");
  assert.equal(session.frame().state.tasks[DEVICE.taskId].ci.status, "passed");

  clickAction(host, "approve");
  frame = session.frame();
  const firstApproval = frame.state.tasks[DEVICE.taskId].approval;
  assert.deepEqual(firstApproval.target, DEVICE);

  clickAction(host, "expire");
  frame = session.frame();
  assert.equal(frame.state.now, 2 + CI_TTL);
  assert.equal(frame.state.tasks[DEVICE.taskId].ci.status, "stale");
  assert.equal(frame.state.tasks[DEVICE.taskId].approval, null);
  assert.equal(frame.state.tasks[DEVICE.taskId].review, "needsReview");

  clickAction(host, "review");
  clickAction(host, "ci-pass");
  clickAction(host, "approve");
  frame = session.frame();
  const task = frame.state.tasks[DEVICE.taskId];
  assert.equal(task.ci.status, "passed");
  assert.deepEqual(task.approval.target, task.target);
  assert.deepEqual(emitted(frame, "hub.reviewApproved").at(-1).data.target, DEVICE);

  const mergeDetails = findAncestorTag(findAnyAction(host, "prepare"), "details");
  assert.ok(mergeDetails);
  assert.equal(findAction(host, "prepare"), null, "merge preparation is hidden in its closed details panel");
  mergeDetails.open = true;
  lab.refresh();
  assert.ok(findAction(host, "prepare"), "opening native details reveals its actions");

  clickAction(host, "prepare");
  frame = session.frame();
  assert.equal(frame.state.tasks[DEVICE.taskId].joined, true);
  assert.deepEqual(frame.state.tasks[DEVICE.taskId].outputs, { codex: true, claude: true });
  assert.equal(emitted(frame, "mockWork.joined").at(-1).data.target.taskId, DEVICE.taskId);

  clickAction(host, "permit");
  frame = session.frame();
  const permission = frame.state.tasks[DEVICE.taskId].permission;
  assert.ok(permission);
  assert.equal(permission.approvalId, frame.state.tasks[DEVICE.taskId].approval.id);
  const oldMerge = findAction(host, "merge");
  const replacement = session.mock({ type: "mockPolicy.grantMerge", target: task.target, approvalId: task.approval.id });
  assert.ok(replacement.ok);
  oldMerge.click();
  assert.equal(session.frame().events.at(-1).data.code, "PERMISSION_REQUIRED");
  assert.equal(session.frame().state.tasks[DEVICE.taskId].merged, false);
  clickAction(host, "merge");

  frame = session.frame();
  const merge = emitted(frame, "hub.mergeSimulated").at(-1);
  assert.ok(merge);
  assert.deepEqual(merge.data.target, DEVICE);
  assert.equal(merge.data.approvalId, frame.state.tasks[DEVICE.taskId].approval.id);
  assert.equal(merge.data.permissionId, replacement.event.data.id);
  assert.equal(frame.state.tasks[DEVICE.taskId].merged, true);
  assert.equal(frame.state.tasks[SIM.taskId].merged, false);
  lab.unmount();
});

test("fixed-task mode records each same-revision output before the domain-gated Gemini join", () => {
  const { host } = createHost();
  const session = createSession();
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId, fixedTask: true });

  assert.equal(findAction(host, "choose"), null);
  assert.equal(findAction(host, "choose-sim"), null);
  assert.equal(findAction(host, "choose-device"), null);
  assert.equal(findAction(host, "prepare"), null, "integrated fixed-task mode has no one-click preparation");
  assert.equal(lab.selectTask(DEVICE.taskId), false, "the selected PR cannot be changed");

  const clock = descendants(host).find(element => element.dataset.simulatedClock === "true");
  assert.ok(clock);
  assert.equal(clock.textContent, "演習内の模擬時計：0 秒");
  assert.equal(findAncestorTag(clock, "details"), null, "integrated simulated time is always visible");

  for (const agent of ["codex", "claude"]) {
    const gate = agentGate(host, agent);
    assert.ok(gate, `${agent} has its own output gate`);
    assert.equal(gate.dataset.revision, "1");
    assert.doesNotMatch(gate.textContent, /\br\d+\b/);
    assert.match(gate.textContent, /未開始/);
    assert.match(gate.textContent, /成果：未発行/);
    const publish = gateAction(gate, `publish-${agent}`);
    assert.ok(publish);
    assert.equal(findAncestorTag(publish, "section"), gate);
    assert.equal(publish.textContent, "成果を発行");
    assert.equal(publish.attributes.get("aria-label"),
      `${agent === "codex" ? "Codex" : "Claude"} の成果を発行`);
    assert.equal(publish.disabled, false, "the per-agent action can start and publish this output");
    assert.equal(gateAction(gate, `start-${agent}`), null, "each contributor has one action row");
  }

  const geminiGate = agentGate(host, "gemini");
  assert.ok(geminiGate);
  assert.equal(gateAction(geminiGate, "join").disabled, true);
  assert.equal(emitted(session.frame(), "mockWork.joined").length, 0);

  clickAction(host, "publish-codex");
  assert.equal(session.frame().state.tasks[SIM.taskId].runs.codex, "running");
  let frame = session.frame();
  assert.equal(frame.state.tasks[SIM.taskId].outputs.codex, true);
  assert.equal(frame.state.tasks[SIM.taskId].outputs.claude, false);
  assert.deepEqual(frame.events.slice(-2).map(event => event.type), ["mockRuns.observed", "mockWork.outputPublished"]);
  assert.deepEqual(frame.events.slice(-2).map(event => event.data.agent), ["codex", "codex"]);
  assert.equal(findAction(host, "join").disabled, true, "one output cannot pass the engine's join gate");
  assert.equal(emitted(frame, "mockWork.joined").length, 0);

  clickAction(host, "publish-claude");
  frame = session.frame();
  assert.deepEqual(frame.state.tasks[SIM.taskId].outputs, { codex: true, claude: true });
  assert.deepEqual(frame.events.slice(-2).map(event => event.type), ["mockRuns.observed", "mockWork.outputPublished"]);
  assert.deepEqual(frame.events.slice(-2).map(event => event.data.agent), ["claude", "claude"]);
  assert.equal(findAction(host, "join").disabled, false);
  clickAction(host, "join");
  frame = session.frame();
  const join = emitted(frame, "mockWork.joined").at(-1);
  assert.ok(join);
  assert.equal(join.data.agent, "gemini");
  assert.deepEqual(join.data.target, SIM);
  assert.equal(frame.state.tasks[SIM.taskId].joined, true);
  assert.equal(findAction(host, "join").textContent, "Gemini に合流");
  assert.match(agentGate(host, "gemini").textContent, /成果：受領済み/);

  session.advanceTo(2);
  lab.refresh();
  assert.equal(descendants(host).find(element => element.dataset.simulatedClock === "true").textContent,
    "演習内の模擬時計：2 秒");
  assert.match(agentGate(host, "codex").textContent, /実行：終了 · 成果：発行済み/);
  assert.match(agentGate(host, "claude").textContent, /実行：観測なし · 成果：発行済み/);
  assert.equal(session.frame().state.tasks[DEVICE.taskId].merged, false, "the other #122 remains untouched");
  lab.unmount();
});

test("fixed-task mode keeps its PR through stale revision, read-only playback and reset", () => {
  const { host } = createHost();
  const session = createSession();
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId, fixedTask: true });

  const firstPublish = findAction(host, "publish-codex");
  assert.equal(firstPublish.disabled, false);
  assert.equal(revise(session, SIM, "mock-sim-pinned-r2").ok, true);
  firstPublish.click();

  let frame = session.frame();
  assert.equal(frame.state.tasks[SIM.taskId].target.revision, 2);
  assert.equal(frame.state.tasks[SIM.taskId].outputs.codex, false);
  assert.equal(emitted(frame, "sim.denied").at(-1).data.code, "STALE_TARGET");
  assert.equal(agentGate(host, "codex").dataset.revision, "2");
  assert.doesNotMatch(agentGate(host, "codex").textContent, /\br\d+\b/);
  assert.equal(findAction(host, "publish-codex").disabled, true);
  assert.ok(findAction(host, "refresh"));
  assert.equal(findAction(host, "choose"), null);

  clickAction(host, "refresh");
  assert.equal(agentGate(host, "codex").dataset.revision, "2");
  assert.equal(findAction(host, "publish-codex").disabled, false);
  clickAction(host, "reset");
  frame = session.frame();
  assert.deepEqual(frame, { state: initialState(), events: [], cursor: 0, length: 0 });
  assert.equal(frame.state.tasks[SIM.taskId].target.revision, 1);
  assert.equal(agentGate(host, "codex").dataset.revision, "1");
  assert.equal(findAction(host, "choose-sim"), null);
  assert.equal(findAction(host, "choose-device"), null);

  session.advanceTo(1);
  session.seek(0);
  lab.refresh();
  assert.equal(findAction(host, "publish-codex").disabled, true, "history remains read-only");
  assert.equal(findAction(host, "publish-codex").disabled, true);
  assert.equal(findAction(host, "join").disabled, true);
  const beforeReadOnlyClick = session.frame();
  findAction(host, "join").click();
  assert.deepEqual(session.frame(), beforeReadOnlyClick);

  clickAction(host, "reset");
  assert.deepEqual(session.frame(), { state: initialState(), events: [], cursor: 0, length: 0 });
  assert.equal(agentGate(host, "codex").dataset.revision, "1");
  assert.equal(findAction(host, "choose"), null);
  lab.unmount();
});

test("fixed-task mode keeps merged output status visible and disables completed actions", () => {
  const { host } = createHost();
  const session = createSession();
  for (const agent of ["codex", "claude"]) {
    assert.equal(session.mock({ type: "mockRuns.observe", target: SIM, agent, status: "running" }).ok, true);
    assert.equal(session.mock({ type: "mockWork.publish", target: SIM, agent }).ok, true);
  }
  assert.equal(session.mock({ type: "mockWork.join", target: SIM }).ok, true);
  assert.equal(session.mock({ type: "mockCI.report", target: SIM, status: "passed" }).ok, true);
  const approval = session.dispatch({ type: "hub.approve", target: SIM });
  assert.equal(approval.ok, true);
  const permission = session.mock({
    type: "mockPolicy.grantMerge", target: SIM, approvalId: approval.event.data.id,
  });
  assert.equal(permission.ok, true);
  assert.equal(session.dispatch({
    type: "hub.merge", target: SIM,
    approvalId: approval.event.data.id, permissionId: permission.event.data.id,
  }).ok, true);

  const lab = mountReviewLab(host, { session, taskId: SIM.taskId, fixedTask: true });
  assert.match(host.textContent, /模擬マージ済み/);
  for (const agent of ["codex", "claude"]) {
    assert.equal(agentGate(host, agent).dataset.revision, "1");
    assert.match(agentGate(host, agent).textContent, /成果：発行済み/);
    assert.equal(findAction(host, `publish-${agent}`).disabled, true);
  }
  assert.equal(findAction(host, "join").disabled, true);
  assert.equal(findAction(host, "prepare"), null);
  lab.unmount();
});

test("fixed reviews scope #122, changed examples and return history to the selected task and playback cursor", () => {
  const session = createSession();
  const cases = [
    [SIM, "Sim", "結果表の単位", "所要時間　12", "所要時間　12 秒", "単位を明記する", "測定場所を明記する"],
    [DEVICE, "Device", "観測条件の記載", "温度　24 ℃", "温度　24 ℃（室内）", "測定場所を明記する", "単位を明記する"],
  ];
  for (const [target, repository, title, before, after, ownNote, otherNote] of cases) {
    const { host } = createHost();
    const lab = mountReviewLab(host, { session, taskId: target.taskId, fixedTask: true });
    const history = () => findTag(host, "details").find(panel => panel.children[0]?.dataset.panel === "history");
    const example = () => descendants(host).find(el => el.tagName === "STRONG" && el.textContent === "確認用の抜粋")
      .parentNode.children[1].textContent;
    assert.equal(findTag(host, "h1")[0].textContent, title);
    assert.ok(host.textContent.includes(`xpotato-demo/${repository} #122（架空の組織・リポジトリ）`));
    assert.equal(example(), before);
    assert.equal(history().open, false);
    assert.match(history().textContent, /0 件.*記録はまだありません/);

    clickAction(host, "return");
    const field = findField(host, "feedback");
    field.value = ownNote;
    field.dispatchEvent(new Event("input"));
    clickAction(host, "submit-return");
    const returnedAt = session.frame().cursor;
    assert.ok(history().textContent.includes(ownNote));
    clickAction(host, "revise");
    assert.equal(example(), before);
    assert.equal(findAction(host, "approve").disabled, true);
    assert.equal(findAction(host, "refresh").textContent, "最新の変更を開く");
    clickAction(host, "refresh");
    assert.equal(example(), after);
    clickAction(host, "review");
    assert.match(history().textContent, /3 件.*レビューを開始.*修正が届きました.*修正を依頼/);
    assert.match(history().textContent, target === SIM ? /秒単位だと分かる/ : /室内で測ったことが分かる/);
    assert.ok(history().textContent.includes(ownNote));
    assert.ok(!history().textContent.includes(otherNote));
    assert.doesNotMatch(history().textContent, /\br\d+\b|mock-|CI|模擬時計/);

    session.seek(returnedAt - 1);
    lab.refresh();
    assert.match(history().textContent, /0 件/);
    assert.equal(example(), before);
    assert.ok(!history().textContent.includes(ownNote));
    session.seek(session.frame().length);
    lab.unmount();
  }
});

test("fixed-task mode requires its map task before mounting", () => {
  const { host } = createHost();
  assert.throws(() => mountReviewLab(host, { fixedTask: true }), /fixedTask requires a known taskId/);
  assert.equal(host.children.length, 0);
});

test("playback is read-only, navigation returns to the tip, and reset plus unmount clean up the mounted lab", () => {
  const { host } = createHost();
  const session = createSession();
  session.advanceTo(2);
  const fullLength = session.frame().length;
  session.seek(1);
  const lab = mountReviewLab(host, { session, taskId: SIM.taskId });

  assert.equal(findAction(host, "send"), null, "commands are absent while viewing history");
  assert.ok(findAction(host, "back"));
  assert.ok(findAction(host, "forward"));
  assert.ok(findAction(host, "latest"));
  assert.equal(session.frame().length, fullLength);

  clickAction(host, "forward");
  assert.equal(session.frame().cursor, 2);
  assert.equal(findAction(host, "send"), null);
  clickAction(host, "latest");
  assert.equal(session.frame().cursor, fullLength);
  const renderedSend = findAction(host, "send");
  assert.ok(renderedSend);
  session.seek(fullLength - 1);
  renderedSend.click();
  assert.equal(session.frame().cursor, fullLength - 1);
  assert.equal(session.frame().length, fullLength, "a command rendered at the tip cannot append during playback");
  assert.equal(session.frame().state.feedback.length, 0);
  assert.equal(findAction(host, "send"), null);
  clickAction(host, "latest");
  assert.equal(session.frame().cursor, fullLength);
  clickAction(host, "back");
  assert.equal(session.frame().cursor, fullLength - 1);
  assert.equal(findAction(host, "send"), null);

  clickAction(host, "reset");
  assert.deepEqual(session.frame(), { state: initialState(), events: [], cursor: 0, length: 0 });
  assert.ok(findAction(host, "choose-sim"));
  assert.ok(findAction(host, "choose-device"));

  const mountedRoot = host.children[0];
  assert.ok(mountedRoot?.isConnected);
  lab.unmount();
  assert.equal(host.children.length, 0);
  assert.equal(mountedRoot.isConnected, false);
  lab.refresh();
  assert.equal(lab.selectTask(SIM.taskId), false);
  assert.equal(host.children.length, 0, "unmounted instances do not rerender or remount");
});
