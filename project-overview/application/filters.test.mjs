import test from "node:test";
import assert from "node:assert/strict";
import {demoFrame, projects, tasks} from "../demo.mjs";
import {demoCatalog} from "./demo-catalog.mjs";
import {commonFilters, filteredTasks, filterGroups, filterSummary, matchingCI, matchingRuns, readFilters, writeFilters} from "./filters.mjs";
import {prepareFrame} from "./progress.mjs";
import {mapLink, readMapRoute} from "./map-route.mjs";
import {readWorkRoute, readWorkRows} from "./work.mjs";
import {filterId, matchesScope, NONE, projectFilterId, taskCatalog, taskIdentity, UNKNOWN} from "./task-scope.mjs";
import {taskLabelText, taskLabelHTML} from "../ui/task-label.mjs";
import {taskProgressHTML} from "../ui/task-progress.mjs";
import {mount as mountWork} from "../work.mjs";
import {FakeDocument, descendants} from "../simulation/ui/fake-dom.mjs";
import {branchLayout} from "../ui/branch-layout.mjs";

const ownerA = {id:"org", name:"組織"};
const ownerB = {id:"person", name:"個人"};
const repoA = {id:"repo-a", name:"同名", ownerId:ownerA.id};
const repoB = {id:"repo-b", name:"同名", ownerId:ownerB.id};
const projectA = {id:"project-a", name:"同名", ownerId:ownerA.id, origin:{kind:"github-project-v2", nodeId:"PV2-fixture"}};
const projectB = {id:"project-b", name:"同名", ownerId:ownerB.id, origin:{kind:"hub"}};
const projectEmpty = {id:"empty", name:"空のプロジェクト", origin:{kind:"hub"}};
const base = {id:"task-a", title:"調査を行う", hubTaskId:"LAB-015", code:"#122", repositoryId:repoA.id, projectId:projectA.id};
const sourceTasks = [
  base,
  {...base, id:"task-b", hubTaskId:"LAB-016", repositoryId:repoB.id},
  {...base, id:"task-c", hubTaskId:"LAB-017", projectId:projectB.id},
  {...base, id:"task-d", hubTaskId:"LAB-018", projectId:null, projectAbsent:true},
  {...base, id:"task-e", hubTaskId:"LAB-019", projectId:"stale-reference"},
  {...base, id:"task-f", hubTaskId:"LAB-020", repositoryId:null, repositoryAbsent:true},
  {...base, id:"task-g", hubTaskId:"LAB-021", repositoryId:null, repositoryAbsent:true, projectId:null, projectAbsent:true},
];
const catalog = taskCatalog({owners:[ownerA, ownerB], repositories:[repoA, repoB],
  projects:[projectA, projectB, projectEmpty], tasks:sourceTasks});
const frame = prepareFrame(demoFrame(0), tasks);
const ids = filters => sourceTasks.filter(task => matchesScope(task, catalog, filters)).map(task => task.id);

test("タスク名と ID を先に表示し、所属とプロジェクト出典を添える", () => {
  const [, b, c, d, e, f, g] = sourceTasks;
  assert.deepEqual(sourceTasks.map(task => taskIdentity(task, catalog).scope),
    ["組織 / 同名", "組織 / 同名", "個人 / 同名", "組織 / 同名", "組織 / プロジェクト不明", "組織 / 同名",
      "所有者対象外 / リポジトリなし"]);
  assert.match(taskLabelHTML(b, catalog), /LAB-016[\s\S]+組織 \/ 同名<svg/);
  assert.equal(taskIdentity(b, catalog).repoName, "個人 / 同名");
  assert.doesNotMatch(taskLabelHTML(c, catalog), /<svg|#122/);
  for (const task of [d, e, g]) assert.doesNotMatch(taskLabelHTML(task, catalog), /<svg/);
  assert.equal(taskIdentity(f, catalog).repoName, "リポジトリなし");
  assert.equal(taskIdentity({...base, repositoryId:"missing"}, catalog).scope, "組織 / 同名");
  assert.equal(taskIdentity({...base, projectId:projectEmpty.id}, catalog).scope, "空のプロジェクト");
  assert.doesNotMatch(taskLabelHTML({...base, hubTaskId:null}, catalog), /#122|class="hub-task-id"/);
  assert.doesNotMatch(taskLabelHTML({...base, title:base.hubTaskId}, catalog), /class="hub-task-id"/);
  const renamed = taskCatalog({owners:[ownerA], repositories:[{...repoA, name:"改名"}], projects:[{...projectA, name:"改名"}]});
  assert.equal(taskIdentity(base, renamed).id, "task-a");
  assert.equal(taskIdentity(base, renamed).scope, "組織 / 改名");
});

test("三軸は軸内 OR・軸間 AND。全解除、明示なし、既存関係の不明は別", () => {
  assert.deepEqual(ids({owner:[ownerA.id], project:[projectFilterId(projectA), NONE]}), ["task-a", "task-d"]);
  assert.deepEqual(ids({repository:[repoA.id, repoB.id], project:[projectFilterId(projectB)]}), ["task-c"]);
  assert.deepEqual(ids({}), sourceTasks.map(task => task.id));
  assert.deepEqual(ids({project:[]}), []);
  assert.deepEqual(ids({project:[UNKNOWN]}), ["task-e"]);
  for (const projectId of [null, undefined, ""]) {
    assert.ok(matchesScope({...base, projectId}, catalog, {project:[UNKNOWN]}));
    assert.ok(!matchesScope({...base, projectId}, catalog, {project:[NONE]}));
  }
  assert.deepEqual(ids({owner:[UNKNOWN], repository:[NONE]}), []);
  assert.deepEqual(ids({owner:[NONE]}), []);
  assert.deepEqual(ids({repository:[NONE], project:[NONE]}), ["task-g"]);
  assert.deepEqual(ids({project:["deleted", projectFilterId(projectB)]}), ["task-c"]);
  assert.notEqual(filterId(NONE), NONE);
  assert.notEqual(filterId(42), filterId("42"));
  assert.notEqual(projectFilterId(projectB), projectFilterId({id:projectFilterId(projectB)}));
});

test("Project 一覧には空の登録済みプロジェクト、未所属・不明の検索導線が残る", () => {
  const route = readWorkRoute(new URLSearchParams("f=1&view=projects"));
  const all = readWorkRows(route, catalog, sourceTasks, frame, [projectA, projectB, projectEmpty]);
  assert.deepEqual(all.map(row => [row.project?.id ?? row.label, row.count]),
    [["project-a", 3], ["project-b", 1], ["empty", 0], ["プロジェクト未所属", 2], ["プロジェクト不明", 1]]);
  const filtered = readWorkRows({...route, filters:{owner:[ownerB.id]}}, catalog, sourceTasks, frame,
    [projectA, projectB, projectEmpty]);
  assert.deepEqual(filtered.map(row => [row.project.id, row.count]), [["project-a", 1]]);
});

test("一覧と共通フィルターで同名でも GitHub 由来のプロジェクトだけに印を付ける", () => {
  const doc = new FakeDocument();
  const elements = new Map();
  doc.getElementById = id => {
    if (!elements.has(id)) elements.set(id, doc.createElement("div"));
    return elements.get(id);
  };
  const get = doc.getElementById;
  get("project-filter").showModal = () => {};
  const win = Object.assign(new EventTarget(), {history:{}, location:new URL("file:///work.html?f=1&view=projects")});
  mountWork(doc, win, {snapshot:{status:"ready", catalog, frame, tasks:sourceTasks, projects:[projectA, projectB, projectEmpty]}});
  get("filter-toggle").dispatchEvent(new Event("click"));

  const marks = node => (node.innerHTML ?? "").match(/class="github-project-mark"/g)?.length ?? 0;
  const cards = get("work-results").children.map(row => row.children[0]);
  const options = descendants(get("filter-fields")).filter(node => node.dataset.filterField === "project");
  assert.deepEqual(cards.map(link => [link.dataset.focusKey, marks(link.children[0])]), [
    ["project:project-a", 1], ["project:project-b", 0], ["project:empty", 0],
    ["project:プロジェクト未所属", 0], ["project:プロジェクト不明", 0],
  ]);
  assert.deepEqual(options.map(input => [input.value, marks(input.parentNode.children[1])]), [
    ["", 0], [projectFilterId(projectA), 1], [projectFilterId(projectB), 0],
    [projectFilterId(projectEmpty), 0], [NONE, 0], [UNKNOWN, 0],
  ]);
});

test("未知選択と他画面の条件が URL で広がらず、範囲外の詳細は開かない", () => {
  const filters = {owner:["fixture-person", "removed"], repository:[], project:[projectFilterId(projects[1])], role:["テスト"], review:["changes"]};
  const params = writeFilters(new URLSearchParams({view:"progress"}), filters);
  assert.deepEqual(readFilters(params), filters);
  assert.equal(params.has("source"), false);
  assert.deepEqual(commonFilters(filters), {owner:filters.owner, repository:[], project:filters.project});
  const summary = filterSummary(filterGroups(demoCatalog, frame, "progress"), filters);
  assert.match(summary, /利用できない選択 \(removed\)/);
  assert.match(summary, /リポジトリ 選択なし/);
  assert.match(summary, /役割 テスト/);
  assert.match(summary, /適用外の条件 1 件/);
  const detail = {view:"overview", mode:"task", task:"HUB-024", filters:{owner:["fixture-person"]}};
  const query = new URL(mapLink(detail), "http://localhost/project/").searchParams;
  const route = readMapRoute(query, tasks, projects, demoCatalog);
  assert.equal(route.mode, "branch");
  assert.equal(route.unavailableTask, "HUB-024");
  assert.notEqual(route.task, "HUB-024");
});

test("モデルと役割を別の試行から拾わず、詳細には兄弟試行が残る", () => {
  const task = demoCatalog.byId.get("HUB-024");
  const noRun = demoCatalog.byId.get("HUB-025");
  assert.deepEqual(filteredTasks([task, noRun], demoCatalog, frame, "progress", {}), [task, noRun]);
  assert.deepEqual(filteredTasks([task, noRun], demoCatalog, frame, "progress", {role:[]}), []);
  assert.deepEqual(filteredTasks([task, noRun], demoCatalog, frame, "progress",
    {model:["GPT-6.2 sol"], role:["テスト"]}), []);
  assert.equal(matchingRuns(task, frame, {model:["GPT-6.2 sol"], role:["テスト"]}).length, 0);
  assert.equal(matchingRuns(task, frame, {model:["GPT-6.2 sol"], role:["実装"], location:["LLM-01"]}).length, 1);
  assert.equal(matchingRuns(task, frame, {}).length, 2);
  assert.deepEqual(filteredTasks(tasks, demoCatalog, frame, "progress", {run:["waiting-approval"], ci:["running"]})
    .map(task => task.id), [task.id]);
});

test("複数 PR・評価対象版があっても CI と判定、対応を同一評価記録で照合する", () => {
  const input = demoFrame(0);
  const task = demoCatalog.byId.get("HUB-021");
  const {targets, reviewDecisions} = input.state.ciEvidence;
  const failure = targets.find(target => target.taskId === task.id);
  const other = {...failure, pr:211, sha:"a".repeat(40), headSha:"a".repeat(40), runId:"another-fixture-run"};
  targets.push(other);
  reviewDecisions.push({source:"synthetic-review", taskId:task.id, repositoryId:task.repositoryId,
    pr:other.pr, sha:other.sha, revision:other.revision, decision:"changes", observedAt:input.now});
  const updated = prepareFrame(input, tasks);
  assert.equal(matchingCI(task, updated, {ci:["failure"], review:["changes"]}).length, 0);
  assert.equal(matchingCI(task, updated, {ci:["unknown"], review:["changes"]})[0].pr, 211);
  assert.equal(matchingCI(task, updated, {ci:["failure"], remediation:["unstarted"]})[0].pr, 21);
  const progress = taskProgressHTML([task], {
    now:updated.now,
    renderTaskLabel:task => taskLabelHTML(task, demoCatalog),
    runsForTask:() => [],
    ciForTask:task => matchingCI(task, updated, {ci:["failure"]}),
  });
  assert.match(progress, /class="ci-pr">PR #21<\/span><strong class="ci-status" data-ci="failure"/);
  assert.doesNotMatch(progress, /PR #211|data-ci="unknown"/);
  assert.deepEqual(filteredTasks(tasks, demoCatalog, frame, "history", {ci:["failure"], review:["changes"]})
    .map(task => task.id), ["HUB-027"]);
});

test("絞り込んだ分岐図に隠れた中間タスクを飛び越える辺は追加されない", () => {
  const chain = ["a", "b", "c"].map(id => ({...base, id, edgesKnown:true}));
  const edges = [["a", "b"], ["b", "c"]].map(([from,to]) => ({
    id:from + to, from, to, kind:"prerequisite", certainty:"confirmed", source:"fixture", satisfied:true,
  }));
  const graph = taskCatalog({tasks:chain, edges});
  const scoped = branchLayout(graph, [chain[0], chain[2]]);
  assert.equal(scoped.ok, true);
  assert.equal(scoped.nodes.length, 2);
  assert.deepEqual(scoped.edges, []);
});
