import assert from "node:assert/strict";
import test from "node:test";
import { DEVICE, SIM } from "./fixtures.mjs";
import { createSession } from "./session.mjs";

const feedback = (target = SIM) => ({ type: "hub.feedback", target: { ...target }, text: "Please review this point." });

test("dispatch appends domain events and returned snapshots cannot mutate the session", () => {
  const session = createSession();
  const input = feedback();
  const response = session.dispatch(input);

  assert.equal(response.ok, true);
  assert.equal(response.event.type, "hub.feedbackRecorded");
  assert.equal(response.event.seq, 1);
  assert.equal(response.state.seq, 1);
  assert.equal(response.state.feedback[0].id, "feedback:1");

  input.target.taskId = "changed";
  response.state.feedback[0].text = "changed";
  response.event.data.target.taskId = "changed";
  const exposed = session.frame();
  exposed.state.feedback[0].text = "also changed";
  exposed.events[0].data.target.taskId = "also changed";

  const frame = session.frame();
  assert.equal(frame.state.feedback[0].text, "Please review this point.");
  assert.equal(frame.events[0].data.target.taskId, SIM.taskId);
  assert.equal(frame.cursor, 1);
  assert.equal(frame.length, 1);
});

test("channels reject raw clock, fixture, and acknowledgement commands without appending", () => {
  const session = createSession();
  const before = session.frame();

  assert.equal(session.dispatch({ type: "mockRuns.observe" }).code, "WRONG_CHANNEL");
  assert.equal(session.dispatch({ type: "clock.advance", to: 1 }).code, "WRONG_CHANNEL");
  assert.equal(session.mock({ type: "mockTransport.ack", feedbackId: "feedback:1" }).code, "WRONG_CHANNEL");
  assert.equal(session.mock({ type: "fixture.inject" }).code, "WRONG_CHANNEL");
  assert.deepEqual(session.frame(), before);
});

test("known malformed commands are recorded as domain denials", () => {
  const session = createSession();
  const response = session.mock({ type: "mockRuns.observe", agent: "codex", status: "running" });

  assert.equal(response.ok, false);
  assert.equal(response.code, "INVALID_INPUT");
  assert.equal(response.event.type, "sim.denied");
  assert.equal(session.frame().length, 1);
  assert.equal(session.frame().state.seq, 1);
});

test("delivery is synchronous, silent delivery emits nothing, and ACK denials come from the domain", () => {
  const session = createSession();
  const empty = session.frame();
  assert.equal(session.deliver("feedback:999", "silent").code, "FEEDBACK_UNKNOWN");
  assert.deepEqual(session.frame(), empty);

  session.dispatch(feedback());
  const beforeSilent = session.frame();

  assert.equal(session.deliver("feedback:1", "silent").ok, true);
  assert.deepEqual(session.frame(), beforeSilent);

  const ack = session.deliver("feedback:1", "ack");
  assert.equal(ack.ok, true);
  assert.equal(ack.event.type, "mockTransport.acknowledged");
  assert.equal(ack.state.feedback[0].delivery, "acknowledged");

  const duplicate = session.deliver("feedback:1", "ack");
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, "ALREADY_ACKNOWLEDGED");
  assert.equal(duplicate.event.type, "sim.denied");

  const unknown = session.deliver("feedback:999", "ack");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "FEEDBACK_UNKNOWN");
  assert.equal(unknown.event.type, "sim.denied");

  const length = session.frame().length;
  assert.equal(session.deliver("feedback:1", "maybe").code, "INVALID_OUTCOME");
  assert.equal(session.deliver(1, "ack").code, "INVALID_FEEDBACK_ID");
  assert.equal(session.frame().length, length);
});

test("advanceTo applies same-time fixture records in array order and rejects invalid or backward time", () => {
  const session = createSession();
  const first = session.advanceTo(1);
  assert.equal(first.ok, true);
  assert.equal(first.state.now, 1);

  const frameAtOne = session.frame();
  const runsAtOne = frameAtOne.events.filter(event => event.at === 1 && event.type === "mockRuns.observed");
  assert.deepEqual(runsAtOne.map(event => event.data.agent), ["codex", "claude"]);
  assert.ok(runsAtOne.every(event => event.data.status === "running" && event.data.target.taskId === SIM.taskId));

  const second = session.advanceTo(2);
  assert.equal(second.ok, true);
  assert.equal(second.state.now, 2);
  assert.deepEqual(
    [second.state.tasks[SIM.taskId].runs.codex, second.state.tasks[SIM.taskId].runs.claude],
    ["ended", "missing"],
  );
  assert.ok(session.frame().events.some(event =>
    event.at === 2 && event.type === "mockCI.reported" && event.data.target.taskId === DEVICE.taskId));

  const beforeInvalid = session.frame();
  assert.equal(session.advanceTo(1_000_001).code, "INVALID_TIME");
  assert.equal(session.advanceTo(1).code, "CLOCK_BACKWARD");
  assert.deepEqual(session.frame(), beforeInvalid);
});

test("inspection is read-only until seeking back to the tip, and reset clears the log", () => {
  const session = createSession();
  session.advanceTo(2);
  const tip = session.frame();

  assert.equal(session.seek(0).state.now, 0);
  const inspecting = session.frame();
  assert.equal(session.dispatch(feedback()).code, "READ_ONLY");
  assert.equal(session.mock({ type: "mockWork.join", target: { ...SIM } }).code, "READ_ONLY");
  assert.equal(session.deliver("feedback:1", "silent").code, "READ_ONLY");
  assert.equal(session.advanceTo(3).code, "READ_ONLY");
  assert.deepEqual(session.frame(), inspecting);
  assert.equal(session.seek(tip.length).state.now, 2);

  assert.equal(session.dispatch(feedback()).ok, true);
  assert.equal(session.frame().length, tip.length + 1);
  const beforeBadSeek = session.frame();
  assert.equal(session.seek(-1).code, "INVALID_CURSOR");
  assert.equal(session.seek(session.frame().length + 1).code, "INVALID_CURSOR");
  assert.deepEqual(session.frame(), beforeBadSeek);

  session.seek(0);
  const reset = session.reset();
  assert.equal(reset.ok, true);
  assert.equal(reset.state.now, 0);
  assert.equal(reset.state.seq, 0);
  assert.deepEqual(session.frame(), { state: reset.state, events: [], cursor: 0, length: 0 });
  assert.equal(session.advanceTo(1).state.now, 1);
});

test("reset and replay reproduce the same log after a revision makes SIM observations stale", () => {
  const session = createSession();
  const revise = () => session.mock({
    type: "mockReview.authorRevision",
    target: { ...SIM },
    head: "mock-sim-pr-122-head-r2",
    base: SIM.base,
  });

  assert.equal(revise().ok, true);
  assert.equal(session.advanceTo(2).ok, true);
  const first = session.frame();
  const staleObservations = first.events.filter(event =>
    event.type === "sim.denied" && event.data.action === "mockRuns.observe");
  assert.equal(staleObservations.length, 4);
  assert.ok(staleObservations.every(event => event.data.code === "STALE_TARGET"));
  assert.ok(first.events.some(event => event.type === "mockCI.reported" &&
    event.data.target.taskId === DEVICE.taskId));

  session.reset();
  assert.equal(revise().ok, true);
  assert.equal(session.advanceTo(2).ok, true);
  assert.deepEqual(session.frame(), first);
});
