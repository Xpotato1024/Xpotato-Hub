import assert from "node:assert/strict";
import test from "node:test";

import { tasks } from "./synthetic.mjs";
import { readDemoHistory } from "./history-demo.mjs";
import { DEVICE, SIM } from "../simulation/fixtures.mjs";
import { compareHistoryKeys, historyCursor } from "../domain/history.mjs";

const DEMO_START = Date.parse("2026-12-05T09:00:00+09:00");
const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;

function readAll(input, maxPages = 8) {
  const events = [];
  let before = input.before ?? null;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = readDemoHistory({ ...input, before });
    events.push(...page.events);
    if (!page.hasMore) return events;
    assert.ok(page.next, "a non-final page must include a continuation cursor");
    before = page.next;
  }
  assert.fail("history pagination did not finish within the bounded fixture");
}

test("history scopes use the exact project and task identities, including separate #122 tasks", () => {
  const sameCode = tasks.filter(task => task.code === "#122");
  assert.deepEqual(sameCode.map(task => task.id).sort(), [SIM.taskId, DEVICE.taskId].sort());

  const simRows = readAll({ projectId: "viewer", taskId: SIM.taskId });
  const deviceRows = readAll({ projectId: "viewer", taskId: DEVICE.taskId });
  assert.ok(simRows.length > 0);
  assert.ok(deviceRows.length > 0);
  assert.ok(simRows.every(event => event.taskIds.includes(SIM.taskId)));
  assert.ok(deviceRows.every(event => event.taskIds.includes(DEVICE.taskId)));
  assert.ok(simRows.every(event => !event.taskIds.includes(DEVICE.taskId)));
  assert.ok(deviceRows.every(event => !event.taskIds.includes(SIM.taskId)));
  assert.throws(() => readDemoHistory({ projectId: "hub", taskId: SIM.taskId }), /taskId/);
});

test("hub project and HUB-024 have more than 40 recent work events and older records", () => {
  const sinceAt = DEMO_START - SEVEN_DAYS;
  const projectRecent = readAll({
    projectId: "hub",
    since: { projectId: "hub", taskId: null, at: sinceAt, seq: 1 },
  });
  const taskRecent = readAll({
    projectId: "hub",
    taskId: "HUB-024",
    since: { projectId: "hub", taskId: "HUB-024", at: sinceAt, seq: 1 },
  });
  assert.ok(projectRecent.length > 40);
  assert.ok(taskRecent.length > 40);
  assert.ok(projectRecent.every(event => event.at > sinceAt));
  assert.ok(taskRecent.every(event => event.at > sinceAt && event.taskIds.includes("HUB-024")));

  const allHub = readAll({ projectId: "hub" });
  assert.ok(allHub.some(event => event.at < sinceAt), "the project history includes older work too");
  assert.ok(allHub.some(event => event.taskIds.length > 1), "the fixture includes shared task events");
});

test("the first page gives hub and HUB-024 the long Japanese work title", () => {
  const projectPage = readDemoHistory({ projectId: "hub" });
  const taskPage = readDemoHistory({ projectId: "hub", taskId: "HUB-024" });
  assert.equal(projectPage.events[0].title, taskPage.events[0].title);
  assert.ok(projectPage.events[0].title.length > 50);
  assert.match(projectPage.events[0].title, /進行パネル/);
  assert.ok(projectPage.events[0].taskIds.includes("HUB-024"));
});

test("viewer exposes a first-page approval event pinned to the frozen SIM r1 target", () => {
  const projectPage = readDemoHistory({ projectId: "viewer" });
  const taskPage = readDemoHistory({ projectId: "viewer", taskId: SIM.taskId });
  const projectApproval = projectPage.events.find(event => event.kind === "approval" &&
    event.taskIds.includes(SIM.taskId));
  const taskApproval = taskPage.events.find(event => event.kind === "approval");

  assert.ok(projectApproval);
  assert.ok(taskApproval);
  assert.deepEqual(projectApproval.target, SIM);
  assert.deepEqual(taskApproval.target, SIM);
  assert.equal(Object.isFrozen(projectApproval.target), true);
  assert.equal(projectApproval.target.revision, 1);
  assert.equal(projectApproval.target.head, "mock-sim-pr-122-head-r1");
});

test("HUB-028 has an empty task history", () => {
  const page = readDemoHistory({ projectId: "hub", taskId: "HUB-028" });
  assert.deepEqual(page.events, []);
  assert.equal(page.hasMore, false);
  assert.equal(page.next, null);
});

test("pagination retains equal-time ordering and does not repeat the boundary event", () => {
  const first = readDemoHistory({ projectId: "hub" });
  const second = readDemoHistory({ projectId: "hub", before: first.next });
  const previousLast = first.events.at(-1);
  const nextFirst = second.events[0];

  assert.equal(first.events.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(previousLast.at, nextFirst.at);
  assert.ok(previousLast.seq > nextFirst.seq);
  assert.ok(second.events.every(event => event.seq !== previousLast.seq));
});

test("since at the newest cursor is empty and equal-time cursors compare sequence", () => {
  const first = readDemoHistory({ projectId: "hub" });
  const newest = first.events[0];
  const afterNewest = readDemoHistory({
    projectId: "hub",
    since: historyCursor({ projectId: "hub", taskId: null }, newest),
  });
  assert.deepEqual(afterNewest.events, []);
  assert.equal(afterNewest.hasMore, false);

  const tieLower = readAll({ projectId: "hub" })[20];
  const afterTieLower = readDemoHistory({
    projectId: "hub",
    since: historyCursor({ projectId: "hub", taskId: null }, tieLower),
  });
  const sameTimeHigherSequence = afterTieLower.events.find(event => event.at === tieLower.at);
  assert.ok(sameTimeHigherSequence);
  assert.ok(sameTimeHigherSequence.seq > tieLower.seq);
});

test("from is inclusive, since is an exclusive lower cursor, and before is an exclusive upper cursor", () => {
  const allHub = readAll({ projectId: "hub" });
  const pivot = allHub[8];
  const cursor = historyCursor({ projectId: "hub", taskId: null }, pivot);
  const fromPage = readDemoHistory({ projectId: "hub", from: pivot.at });
  const sincePage = readDemoHistory({ projectId: "hub", since: cursor });
  const beforePage = readDemoHistory({ projectId: "hub", before: cursor });

  assert.ok(fromPage.events.some(event => event.at === pivot.at));
  assert.ok(sincePage.events.every(event => compareHistoryKeys(event, pivot) > 0));
  assert.ok(beforePage.events.every(event => compareHistoryKeys(event, pivot) < 0));
});
