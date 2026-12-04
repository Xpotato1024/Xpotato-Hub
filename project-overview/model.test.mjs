import test from "node:test";
import assert from "node:assert/strict";
import { actions, activity, review } from "./model.mjs";
import { demoFrame, edges, projects, repositories, tasks } from "./demo.mjs";

const task = { id: "T-1", repositoryId: "repo-a" };
const llm = { taskId: task.id, runId: "run-a", runnerId: "llm-01", startedAt: 0 };
const ws = { ...llm, runId: "run-b", runnerId: "ws-01" };
const cloud = { ...llm, runId: "run-c", runnerId: "cloud" };

function pulse(run, id, observedAt, phase, status = "active") {
  return { id, taskId: run.taskId, runId: run.runId, runnerId: run.runnerId, status, phase, observedAt };
}
function link(id, runnerId, observedAt, status) {
  return { id, runnerId, observedAt, status };
}
function harness(runs, heartbeats, connections = []) {
  return { harness: { runs, heartbeats, connections } };
}
function demoActivity(taskId, seconds) {
  const {state, now} = demoFrame(seconds);
  return activity(state, tasks.find(item => item.id === taskId), now);
}
function ci(id, observedAt, ciStatus, repositoryId = task.repositoryId) {
  return { id, repositoryId, taskId: task.id, pr: "#122", ciStatus, observedAt };
}

test("demo fixture exposes stable project, repository, task, and edge identities", () => {
  assert.deepEqual(projects.map(({ id }) => id), ["hub", "viewer"]);
  assert.ok(projects.some(({ id, name }) => id === "hub" && name === "Xpotato Hub"));
  assert.ok(repositories.every(({ id, projectId }) => id && projects.some((project) => project.id === projectId)));
  assert.ok(tasks.every(({ id, title, projectId, repositoryId }) => id && title && projects.some((project) => project.id === projectId) && repositories.some((repository) => repository.id === repositoryId)));
  assert.equal(new Set(tasks.map(({ id }) => id)).size, tasks.length);
  assert.ok(edges.every(({ id }) => typeof id === "string" && id.length > 0));
  assert.deepEqual(edges[0], { id: "edge-hub-021-024", from: "HUB-021", to: "HUB-024", source: "issue", satisfied: true });
  assert.deepEqual(edges[1], { id: "edge-hub-024-025", from: "HUB-024", to: "HUB-025", source: "issue", satisfied: false });
  assert.equal(edges[2].from, null);
});

test("same-project PR numbers remain scoped to stable repositories and the direct Sim prerequisite", () => {
  const sim = tasks.find(item => item.id === "task:viewer:sim:pr:122");
  const device = tasks.find(item => item.id === "task:viewer:device:pr:122");
  const paper = tasks.find(item => item.id === "task:viewer:paper:pr:126");
  assert.ok(sim && device && paper);
  assert.equal(sim.projectId, device.projectId);
  assert.equal(device.projectId, paper.projectId);
  assert.equal(sim.code, "#122");
  assert.equal(device.code, "#122");
  assert.equal(paper.code, "#126");
  assert.notEqual(sim.repositoryId, device.repositoryId);
  assert.deepEqual(edges.find(edge => edge.id === "edge:viewer:sim122:paper126"), {
    id: "edge:viewer:sim122:paper126",
    from: sim.id,
    to: paper.id,
    source: "Sim · PR #122 → Paper #126",
    reason: "Sim の検証結果が確定してから Paper の測定条件を更新する。",
    satisfied: false,
  });

  const {state, now} = demoFrame(0);
  assert.deepEqual(activity(state, sim, now).runs.map(({runId, runner, freshness}) => [runId, runner, freshness]), [
    ["run-viewer-sim-llm-01", "LLM-01", "fresh"],
  ]);
  assert.deepEqual(activity(state, device, now).runs.map(({runId, runner, freshness}) => [runId, runner, freshness]), [
    ["run-viewer-device-cloud-01", "クラウド", "fresh"],
  ]);
  assert.equal(activity(state, paper, now).kind, "waiting");
  assert.equal(activity(state, paper, now).plan.phase, "Sim PR #122 待ち");
  assert.deepEqual(activity(state, paper, now).runs, []);
  assert.deepEqual(review(state, sim), {
    repositoryId: "repo:viewer:sim", pr: "#122", ciStatus: "unknown", ci: "CI 状態不明", observedAt: now - 30_000,
  });
  assert.deepEqual(review(state, device), {
    repositoryId: "repo:viewer:device", pr: "#122", ciStatus: "success", ci: "CI 成功", observedAt: now - 20_000,
  });
  assert.deepEqual(actions(state, paper), {
    repositoryId: "repo:viewer:paper", pr: "#126", status: "queued", observedAt: now - 10_000,
  });
});

test("Sim run closes at 09:00:20; Actions runs at :40 while Paper waits and Device stays active", () => {
  const sim = tasks.find(item => item.id === "task:viewer:sim:pr:122");
  const device = tasks.find(item => item.id === "task:viewer:device:pr:122");
  const paper = tasks.find(item => item.id === "task:viewer:paper:pr:126");
  const initial = demoFrame(0);
  const at20 = demoFrame(20);
  const at40 = demoFrame(40);
  assert.equal(actions(initial.state, sim), null);

  assert.equal(activity(initial.state, sim, initial.now).kind, "active");
  assert.equal(activity(at20.state, sim, at20.now).kind, "waiting");
  assert.equal(activity(at20.state, sim, at20.now).runs.length, 0);
  assert.equal(actions(at20.state, sim).status, "queued");

  assert.equal(activity(at40.state, sim, at40.now).kind, "waiting");
  assert.equal(actions(at40.state, sim).status, "running");
  assert.equal(activity(at40.state, paper, at40.now).kind, "waiting");
  assert.equal(activity(at40.state, paper, at40.now).plan.phase, "Sim PR #122 待ち");
  assert.deepEqual(activity(at40.state, paper, at40.now).runs, []);
  assert.deepEqual(activity(at40.state, device, at40.now).runs, [{
    runId: "run-viewer-device-cloud-01", phase: "別環境で実行中", runner: "クラウド", freshness: "fresh", observedAt: at40.now - 40_000,
  }]);
});

test("source communication loss and last-seen times stay independent across same-project tasks", () => {
  const sim = tasks.find(item => item.id === "task:viewer:sim:pr:122");
  const device = tasks.find(item => item.id === "task:viewer:device:pr:122");
  const now = demoFrame(30).now;
  const simActivity = demoActivity(sim.id, 30);
  const deviceActivity = demoActivity(device.id, 30);
  const hubActivity = demoActivity("HUB-024", 30);
  assert.equal(simActivity.kind, "waiting");
  assert.equal(simActivity.runs.length, 0);
  assert.deepEqual(hubActivity.runs.map(({runner, freshness, observedAt}) => [runner, freshness, observedAt]), [
    ["LLM-01", "fresh", now], ["WS-01", "disconnected", now - 15_000],
  ]);
  assert.deepEqual(deviceActivity.runs[0], {
    runId: "run-viewer-device-cloud-01", phase: "別環境で実行中", runner: "クラウド", freshness: "fresh", observedAt: now - 30_000,
  });
});

test("one mixed task keeps the fresh LLM phase and the last WS observation through disconnect", () => {
  const state = harness([llm, ws], [
    pulse(ws, "w", 8_000, "テスト中"), pulse(llm, "l", 9_000, "実装中"),
    pulse(ws, "offline", 10_000, "未確認"),
  ], [link("down", ws.runnerId, 9_500, "disconnected")]);
  assert.deepEqual(activity(state, task, 10_000), {
    kind: "active", plan: null, runs: [
      { runId: llm.runId, phase: "実装中", runner: "LLM-01", freshness: "fresh", observedAt: 9_000 },
      { runId: ws.runId, phase: "テスト中", runner: "WS-01", freshness: "disconnected", observedAt: 8_000 },
    ],
  });
});

test("cloud and LLM can run simultaneously, including two runs on the same placement", () => {
  const second = { ...llm, runId: "run-d" };
  const runs = [cloud, llm, second];
  const state = harness(runs, runs.map(run => pulse(run, "e-" + run.runId, 20, "作業中")));
  const result = activity(state, task, 20);
  assert.equal(result.kind, "active");
  assert.deepEqual(result.runs.map(run => [run.runId, run.runner]), [
    ["run-a", "LLM-01"], ["run-c", "クラウド"], ["run-d", "LLM-01"],
  ]);
});

test("newer waiting plan is independent of fresh evidence and of stale-only evidence", () => {
  const state = harness([llm], [pulse(llm, "l", 1_000, "実装中")]);
  const plan = { status: "waiting", phase: "依存待ち", observedAt: 2_000 };
  state.plans = [{ id: "plan", taskId: task.id, ...plan }];
  for (const [now, expected] of [[61_000, "active"], [61_001, "stale"]]) {
    const result = activity(state, task, now);
    assert.equal(result.kind, expected);
    assert.deepEqual(result.plan, plan);
    assert.equal(result.runs[0].observedAt, 1_000);
    assert.equal(result.runs[0].freshness, expected === "active" ? "fresh" : "expired");
  }
  state.harness.heartbeats = [];
  assert.deepEqual(activity(state, task, 61_001), { kind: "waiting", plan, runs: [] });
  assert.deepEqual(activity({}, { ...task, planned: true }, 0).plan,
    { status: "planned", phase: null, observedAt: null });
});

test("reconnect requires a later pulse; repeated connected notices do not invalidate it", () => {
  const state = harness([ws], [
    pulse(ws, "before", 10, "テスト中"), pulse(ws, "during", 25, "切断中"),
    pulse(ws, "tie", 30, "同時刻"), pulse(ws, "after", 31, "再テスト中"),
  ], [link("up", ws.runnerId, 30, "connected"), link("down", ws.runnerId, 20, "disconnected"),
    link("still-up", ws.runnerId, 32, "connected")]);
  assert.equal(activity(state, task, 20).runs[0].freshness, "disconnected");
  const pending = activity(state, task, 30);
  assert.equal(pending.kind, "stale");
  assert.deepEqual(pending.runs[0], {
    runId: ws.runId, runner: "WS-01", phase: "テスト中", observedAt: 10, freshness: "awaiting-heartbeat",
  });
  assert.equal(activity(state, task, 32).runs[0].phase, "再テスト中");
  assert.equal(activity(state, task, 32).kind, "active");
});

test("runner, task, run and time must match the binding before a heartbeat or completion is accepted", () => {
  const run = { ...llm, startedAt: 50 };
  const current = pulse(run, "ok", 60, "実装中");
  const badRunner = { ...current, id: "wrong-runner", runnerId: ws.runnerId, observedAt: 70, phase: "別環境" };
  const state = harness([run], [
    current, badRunner, { ...badRunner, id: "wrong-end", status: "completed" },
    { ...current, id: "old-end", status: "completed", observedAt: 49 },
    { ...current, id: "wrong-task", taskId: "T-2", observedAt: 75 },
    { ...current, id: "absent-run", runId: "other", observedAt: 77 },
    { ...current, id: "", observedAt: 78 }, { ...current, observedAt: NaN },
    { ...current, id: "future-end", observedAt: 100, status: "completed" },
  ]);
  assert.deepEqual(activity(state, task, 80).runs, [
    { runId: run.runId, runner: "LLM-01", phase: "実装中", observedAt: 60, freshness: "fresh" },
  ]);
  assert.equal(activity(state, task, 100).kind, "unknown");
});

test("an unknown placement stays unnamed; an unbound or ambiguous identity cannot claim a named device", () => {
  const unknown = { ...llm, runnerId: "unmapped-runner" };
  const event = { ...pulse(unknown, "u", 1, "作業中"), runner: "LLM-01" };
  const unnamed = activity(harness([unknown], [event]), task, 1);
  assert.equal(unnamed.kind, "active");
  assert.equal(unnamed.runs[0].runner, null);
  const unbound = { ...pulse(llm, "spoof", 1, "作業中"), runner: "LLM-01" };
  for (const bindings of [[], [llm, { ...llm, runnerId: "cloud" }], [{ ...llm, startedAt: 2 }]]) {
    assert.deepEqual(activity(harness(bindings, [unbound]), task, 1), { kind: "unknown", plan: null, runs: [] });
  }
  const legacy = { id: "legacy", taskId: task.id, runner: "WS-01", status: "active", observedAt: 1 };
  assert.deepEqual(activity(harness([ws], [legacy]), task, 1).runs, []);
});

test("late completion closes only its run and duplicate or late pulses cannot reopen it", () => {
  const successor = { ...llm, runId: "run-new", startedAt: 30 };
  const events = [
    pulse(llm, "old", 10, "実装中"), pulse(successor, "new", 35, "テスト中"),
    pulse(llm, "old-end", 40, null, "completed"), pulse(llm, "old-replay", 41, "実装中"),
  ];
  for (const reordered of [events, [events[3], events[1], events[2], events[2], events[0]]]) {
    const result = activity(harness([llm, successor], reordered), task, 45);
    assert.equal(result.kind, "active");
    assert.deepEqual(result.runs.map(({runId, phase}) => [runId, phase]), [["run-new", "テスト中"]]);
  }
});

test("duplicate and out-of-order observations are idempotent, including at the TTL boundary", () => {
  const newest = pulse(llm, "new", 9_500, "新しい段階");
  const events = [newest, pulse(llm, "old", 8_000, "古い段階"), newest,
    { ...newest, observedAt: 9_900 }, pulse(llm, "future", 90_000, "未来")];
  for (const order of [events, events.toReversed()]) {
    const state = harness([llm, llm], order);
    assert.deepEqual(activity(state, task, 69_500).runs, [
      { runId: llm.runId, phase: "新しい段階", runner: "LLM-01", freshness: "fresh", observedAt: 9_500 },
    ]);
    assert.equal(activity(state, task, 69_501).kind, "stale");
  }
});

test("GitHub Actions history and queued/running CI never infer a Codex run or task plan", () => {
  const state = { now: 10, githubHistory: [{ id: "gh", taskId: task.id, status: "in_progress", runner: "LLM-01" }] };
  for (const status of ["running", "queued"]) {
    state.githubActions = [{ id: "actions", repositoryId: task.repositoryId, taskId: task.id, status, observedAt: 4 }];
    assert.deepEqual(actions(state, task), { repositoryId: task.repositoryId, pr: null, status, observedAt: 4 });
    assert.equal(review(state, task), null);
    assert.deepEqual(activity(state, task, 10), { kind: "unknown", plan: null, runs: [] });
  }
  state.githubReviews = [ci("old-review", 1, "running")];
  state.githubActions.push({ ...state.githubActions[0], id: "end", status: "success", observedAt: 6 });
  assert.equal(actions(state, task).status, "success");
  assert.equal(review(state, task).ciStatus, "running");
});

test("PR #122 and repeated delivery IDs stay scoped to repository and task in either arrival order", () => {
  const records = [ci("old", 1, "success"), ci("same", 7, "running"), ci("same", 7, "running"),
    ci("same", 8, "failure"), ci("same", 8, "queued", "repo-b"), ci("future", 11, "failure"),
    { ...ci("unscoped", 9, "failure"), repositoryId: undefined },
    { ...ci("other-task", 9, "cancelled"), taskId: "T-2" }];
  for (const githubReviews of [records, records.toReversed()]) {
    const state = { now: 10, githubReviews, githubActions: githubReviews.map(({ciStatus, ...record}) =>
      ({...record, status: ciStatus})) };
    assert.deepEqual(review(state, task), {
      repositoryId: "repo-a", pr: "#122", ciStatus: "running", ci: "CI 実行中", observedAt: 7,
    });
    assert.deepEqual(review(state, { ...task, repositoryId: "repo-b" }), {
      repositoryId: "repo-b", pr: "#122", ciStatus: "queued", ci: "CI 待機中", observedAt: 8,
    });
    assert.equal(review(state, { ...task, repositoryId: "repo-c" }), null);
    assert.equal(actions(state, task).status, "running");
    assert.equal(actions(state, { ...task, repositoryId: "repo-b" }).status, "queued");
    assert.equal(actions(state, { ...task, repositoryId: "repo-c" }), null);
  }
});

test("demo starts at 09:00 JST with distinct unknown, waiting, stale and active tasks", () => {
  assert.equal(demoFrame(0).now, Date.parse("2026-12-05T09:00:00+09:00"));
  for (const [id, kind] of [["HUB-024", "active"], ["HUB-026", "active"], ["VIEW-012", "active"],
    ["HUB-025", "waiting"], ["HUB-027", "stale"], ["HUB-028", "unknown"]]) {
    assert.equal(demoActivity(id, 0).kind, kind, id);
  }
  assert.equal(demoActivity("HUB-027", 0).runs[0].observedAt, demoActivity("HUB-027", 120).runs[0].observedAt);
});

test("demo replays split work, WS disconnect, simultaneous cloud/LLM and WS recovery", () => {
  const runsByRunner = seconds => new Map(demoActivity("HUB-024", seconds).runs.map(run => [run.runner, run]));
  assert.equal(runsByRunner(0).get("LLM-01").phase, "実装中");
  assert.equal(runsByRunner(0).get("WS-01").phase, "テスト中");
  assert.equal(runsByRunner(30).get("WS-01").freshness, "disconnected");
  assert.equal(runsByRunner(60).get("LLM-01").freshness, "fresh");
  assert.equal(runsByRunner(60).get("クラウド").freshness, "fresh");
  assert.equal(runsByRunner(120).get("WS-01").freshness, "fresh");
});

test("demo frame stays deterministic and bounded for long-lived or invalid elapsed values", () => {
  const huge = demoFrame(Number.MAX_VALUE);
  assert.deepEqual(huge, demoFrame(365 * 24 * 60 * 60));
  assert.ok(Number.isSafeInteger(huge.now));
  assert.ok(huge.state.harness.heartbeats.length < 20);
  assert.deepEqual(demoFrame(-1), demoFrame(0));
  assert.deepEqual(demoFrame(Number.NaN), demoFrame(0));
});
