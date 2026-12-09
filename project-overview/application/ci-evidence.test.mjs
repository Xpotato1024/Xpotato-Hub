import assert from "node:assert/strict";
import test from "node:test";
import {ciEvidence} from "../domain/ci-evidence.mjs";
import {demoFrame, edges, repositories, tasks} from "../demo.mjs";
import {taskProgressHTML} from "../ui/task-progress.mjs";
import {readTask} from "./progress.mjs";
import {focusedTaskHTML, taskDetailHTML} from "../ui/views.mjs";

const minute = 60_000;
const now = Date.UTC(2026, 11, 5);
const task = {id:"test", repositoryId:"repo"};
const target = {source:"synthetic-actions", repositoryId:"repo", taskId:"test", pr:12, revision:"pr-head",
  headSha:"1".repeat(40), baseSha:"2".repeat(40), sha:"1".repeat(40), workflow:"build", runId:"42",
  attempt:2, snapshotVersion:3};
const job = (id, status, at = now - minute) => ({id, name:id, status, at});
const policy = {source:"synthetic-policy", requiredJobs:["lint"]};
function input(status = "success") {
  const snapshot = {...target, version:3, status, shape:"linux+mac", observedAt:now, startedAt:now - 2 * minute,
    jobs:[job("lint", status)], inventoryComplete:true, jobIds:["lint"]};
  return {targets:[{...target}], snapshots:[snapshot], remediations:[], history:[]};
}
const read = (data, clock = now) => ciEvidence(data, task, clock);

for (const [name, changes] of Object.entries({
  "other source":{source:"github"}, "other task":{taskId:"different"}, "other repo":{repositoryId:"other"},
  "same SHA, other PR":{pr:13}, "previous head":{sha:"3".repeat(40), headSha:"3".repeat(40)},
  "new base":{baseSha:"4".repeat(40)}, "merge candidate":{revision:"merge-candidate"},
  "merge group":{revision:"merge-group"}, "different workflow":{workflow:"test"},
  "previous run":{runId:"41"}, "previous attempt":{attempt:1}, "delayed old version":{version:2},
})) {
  test("green evidence is isolated from " + name, () => {
    const data = input();
    Object.assign(data.snapshots[0], changes);
    assert.equal(read(data).status, "unknown");
    assert.equal(read(data).progress, null);
  });
}

test("delivery order or matching timestamps cannot select an old success", () => {
  const data = input("failure");
  const old = {...data.snapshots[0], version:2, status:"success", jobs:[job("lint", "success")]};
  for (const snapshots of [[old, ...data.snapshots], [...data.snapshots, old]]) {
    assert.equal(read({...data, snapshots}).status, "failure");
  }
  assert.equal(read({...data, snapshots:[old]}).status, "unknown");
  assert.equal(read({...data, snapshots:[{...old, version:3}, ...data.snapshots]}).status, "unknown");
});

for (const [name, selectedPolicy, expected] of [
  ["omitted workflow", null, "unknown"], ["required by policy", policy, "required"],
  ["explicit exemption", {source:"synthetic-policy", applicable:false}, "excluded"],
  ["unverified exemption", {applicable:false}, "unknown"],
]) {
  test(name + " without a run", () => {
    const data = input();
    Object.assign(data.targets[0], {runId:null, attempt:null, policy:selectedPolicy});
    data.snapshots = [];
    assert.equal(read(data).status, expected);
    assert.equal(read(data).progress, null);
  });
}

for (const [name, runStatus, statuses, snapshot, required, status, progress] of [
  ["skip completes one job", "running", ["skipped","running"], {}, [], "running", [1,2,0]],
  ["skip is not passed", "success", ["success","skipped"], {}, [], "skipped", [2,2,1]],
  ["neutral conclusion", "neutral", ["neutral"], {}, [], "neutral", [1,1,0]],
  ["cancelled conclusion", "cancelled", ["cancelled"], {}, [], "cancelled", [1,1,0]],
  ["timed out conclusion", "timed_out", ["timed_out"], {}, [], "timed_out", [1,1,0]],
  ["partial green", "success", ["success"], {inventoryComplete:false}, [], "unknown", null],
  ["manifest missing", "running", ["running"], {jobIds:null}, [], "running", null],
  ["unseen matrix leg", "running", ["running"], {jobIds:["0","1"]}, [], "running", null],
  ["duplicate manifest", "running", ["running","running"], {jobIds:["0","0"]}, [], "running", null],
  ["required check missing", "success", ["success"], {}, ["external"], "required", null],
  ["run still active", "running", ["success"], {}, [], "running", null],
  ["unknown result", "success", ["novel"], {}, [], "unknown", [0,1,0]],
  ["failed leg takes priority", "running", ["running","failure"], {}, ["external"], "failure", null],
]) {
  test(name, () => {
    const data = input(runStatus);
    data.targets[0].policy = {...policy, requiredJobs:required};
    const jobs = statuses.map((state, i) => job(String(i), state));
    Object.assign(data.snapshots[0], {jobs, jobIds:jobs.map(row => row.id)}, snapshot);
    const ci = read(data);
    assert.equal(ci.status, status);
    assert.deepEqual(ci.progress && [ci.progress.done, ci.progress.total, ci.progress.passed], progress);
    if (required.length) assert.ok(ci.jobs.some(row => row.status === "missing"));
  });
}

test("only an explicit matching start after the failure counts as remediation", () => {
  const data = input("failure");
  const start = {source:"synthetic-agent", target, kind:"remediation-started", jobId:"lint", at:now};
  for (const invalid of [{source:"other"}, {kind:"online"}, {kind:"task-active"}, {jobId:"other"},
    {at:now - 2 * minute}, {at:now + 1}, {target:{...target, attempt:1}}, {target:{...target, sha:"2".repeat(40)}}]) {
    data.remediations = [{...start, ...invalid}];
    assert.equal(read(data).remediation, "unstarted");
  }
  data.remediations = [start];
  assert.equal(read(data).remediation, "started");
});

function timedRun() {
  const data = input("running");
  data.history = [4, 6, 7, 19].map((minutes, i) => {
    const completedAt = now - (i + 1) * 86_400_000;
    return {...target, shape:"linux+mac", status:"success", runId:String(i), completedAt,
      startedAt:completedAt - minutes * minute};
  });
  return data;
}
test("ETA subtracts running wall time from the median, rounded to minutes", () => {
  const data = timedRun();
  assert.equal(read(data).etaMinutes, 5); // median 6.5 min minus 2 min elapsed
  assert.equal(read(data, now + 2 * minute).etaMinutes, 3);
  assert.equal(read(data, now + 5 * minute).etaMinutes, null);
  data.history = data.history.slice(0, 3);
  assert.equal(read(data).etaMinutes, 4);
});
for (const [name, overrides] of Object.entries({
  "untrusted source":{source:"other"}, "different workflow":{workflow:"test"},
  "different shape":{shape:"linux"}, "different repo":{repositoryId:"other"}, "other revision kind":{revision:"merge-group"},
  "incomplete run":{status:"running"}, "active run itself":{runId:"42"}, "duplicate run":{runId:"1"},
  "future finish":{completedAt:now + 1}, "nonpositive duration":{startedAt:now},
  "old sample":{startedAt:now - 33 * 86_400_000, completedAt:now - 32 * 86_400_000},
})) {
  test("ETA suppressed with only two comparable samples: " + name, () => {
    const data = timedRun();
    data.history.length = 3;
    Object.assign(data.history[0], overrides);
    assert.equal(read(data).etaMinutes, null);
  });
}
test("freshness uses last verification and suppresses stale and future evidence", () => {
  const data = timedRun();
  const stale = read(data, now + 5 * minute + 1);
  assert.deepEqual([stale.status, stale.etaMinutes, stale.progress], ["stale", null, null]);
  assert.equal(read(data, now - 1).status, "unknown");
  const finished = input();
  finished.snapshots[0].jobs[0].at -= 86400_000;
  assert.equal(read(finished).status, "success");
  finished.snapshots[0].jobs[0].at = now + minute;
  assert.equal(read(finished).status, "unknown");
});
test("unavailable collections and malformed snapshots fail closed", () => {
  for (const data of [null, {}, {targets:[null]}, {targets:[target]}, {targets:[target], snapshots:[null]},
    {...input(), snapshots:[{...input().snapshots[0], jobs:[null]}]}]) {
    assert.equal(read(data).status, "unknown");
  }
});

test("overview, progress and task detail agree while legacy success stays in history", () => {
  const frame = demoFrame(0);
  const catalog = {tasks, edges, repos:new Map(repositories.map(r => [r.id,r])), byId:new Map(tasks.map(t => [t.id,t]))};
  const progress = selected => taskProgressHTML([selected], {
    now:frame.now, renderTaskLabel:() => "", runsForTask:() => [], ciForTask:task => readTask(frame, task).ciRecords,
  });
  for (const [id, label] of [["HUB-021","CI失敗 · 未着手"], ["HUB-027","CI失敗 · 対応中"]]) {
    const selected = catalog.byId.get(id);
    const panel = focusedTaskHTML(selected, frame, catalog);
    for (const html of [panel, progress(selected), taskDetailHTML(selected, frame, catalog)]) {
      assert.ok(html.includes(label));
      assert.ok(!html.includes("マージ可能"));
    }
    assert.match(panel, /<\/summary><div class="ci-detail">/);
    assert.doesNotMatch(panel, /ci-origin|合成データ/);
    assert.match(panel, /ジョブの状態と最終更新/);
    if (id === "HUB-021") assert.match(panel, /PR・CIの履歴[\s\S]*成功/);
  }
  const selected = catalog.byId.get("HUB-024");
  frame.state.ciEvidence.targets.find(row => row.taskId === selected.id).attempt++;
  assert.match(progress(selected), /CI未確認/);
  assert.doesNotMatch(taskDetailHTML(selected, frame, catalog), /CI検証中/);
});
