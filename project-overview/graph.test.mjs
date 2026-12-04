import test from "node:test";
import assert from "node:assert/strict";
import { tasks, edges, repositories, demoFrame } from "./demo.mjs";
import { focusedTaskHTML } from "./views.mjs";
import { buildPrerequisiteGraph } from "./domain/graph.mjs";
import { pathHTML } from "./ui/graph.mjs";

const catalog = {
  edges,
  byId: new Map(tasks.map(task => [task.id, task])),
  repos: new Map(repositories.map(repository => [repository.id, repository])),
};
const task = id => catalog.byId.get(id);
const frame = { now: Date.parse("2026-12-05T09:00:00+09:00"), state: {} };
const renderSelected = (selected, _frame, _catalog, compact) =>
  '<div class="selected-node" data-compact="' + String(compact) + '"><span>' + selected.code +
  "</span> " + selected.title + "</div>";

test("the map selection shows immediate neighbors and only that task's observed PR and CI", () => {
  const panel = id => focusedTaskHTML(task(id), demoFrame(0), catalog);
  const current = panel("HUB-024");
  assert.match(current, /data-focus-task="HUB-021"/);
  assert.match(current, /data-focus-task="HUB-025"/);
  assert.doesNotMatch(current, /data-focus-task="HUB-026"/);
  assert.match(current, /#24/);
  assert.match(current, /overview-tests/);
  assert.match(current, /08:58:45/);
  assert.match(current, /08:59:30/);

  const missing = panel("HUB-026");
  assert.match(missing, /data-focus-task="HUB-021"/);
  assert.doesNotMatch(missing, /<time\b|overview-tests|#24/);
  assert.match(missing, /記録なし|記録はありません|未観測/);

  const sim = panel("task:viewer:sim:pr:122");
  const device = panel("task:viewer:device:pr:122");
  assert.match(sim, /#122/);
  assert.match(device, /#122/);
  assert.match(sim, /08:59:30/);
  assert.doesNotMatch(sim, /08:59:40/);
  assert.match(device, /08:59:40/);
  assert.doesNotMatch(device, /08:59:30/);
});

test("selected Hub task keeps its direct predecessor and successor routes", () => {
  const result = buildPrerequisiteGraph(catalog, task("HUB-024"));
  assert.equal(result.ok, true);
  assert.deepEqual(result.before.map(edge => edge.from), ["HUB-021"]);
  assert.deepEqual(result.after.map(edge => edge.to), ["HUB-025"]);

  const html = pathHTML(task("HUB-024"), frame, catalog, false, renderSelected);
  assert.ok(html.indexOf("HUB-021") < html.indexOf("HUB-024"));
  assert.ok(html.indexOf("HUB-024") < html.indexOf("HUB-025"));
  assert.match(html, /前の作業/);
  assert.match(html, /選択中/);
  assert.match(html, /後続/);
  assert.doesNotMatch(html, /HUB-026/);
});

test("the default Hub fixture exposes a confirmed split and a join with one incomplete leg", () => {
  const split = buildPrerequisiteGraph(catalog, task("HUB-021"));
  assert.equal(split.ok, true);
  assert.equal(split.counts.after.confirmed, 2);
  assert.equal(split.counts.after.satisfied, 2);
  assert.equal(split.counts.after.incomplete, 0);

  const join = buildPrerequisiteGraph(catalog, task("HUB-025"));
  assert.equal(join.ok, true);
  assert.equal(join.counts.before.confirmed, 2);
  assert.equal(join.counts.before.satisfied, 1);
  assert.equal(join.counts.before.incomplete, 1);
  const html = pathHTML(task("HUB-025"), frame, catalog, false, renderSelected);
  assert.match(html, /2件が合流 · 1\/2充足/);
});

test("candidate and unknown relations stay distinct and never count as confirmed prerequisites", () => {
  const paperId = "task:viewer:paper:pr:126";
  const result = buildPrerequisiteGraph(catalog, task(paperId));
  assert.equal(result.ok, true);
  assert.equal(result.counts.before.confirmed, 1);
  assert.equal(result.counts.before.incomplete, 1);
  assert.equal(result.counts.before.candidate, 1);
  assert.equal(result.counts.before.unknown, 0);

  const html = pathHTML(task(paperId), frame, catalog, false, renderSelected);
  assert.match(html, /Sim · PR #122 → Paper #126/);
  assert.match(html, /Device \/ #122/);
  assert.match(html, /候補/);
  assert.match(html, /Sim の検証結果が確定してから Paper の測定条件を更新する。/);
  assert.match(html, /data-focus-task="task:viewer:sim:pr:122"/);
  assert.match(html, /data-focus-task="task:viewer:device:pr:122"/);
  assert.match(html, /data-focus-key="prerequisite-before-task:viewer:sim:pr:122"/);
  assert.doesNotMatch(html, /run-viewer/);

  const unresolved = pathHTML(task("HUB-028"), frame, catalog, false, renderSelected);
  assert.match(unresolved, /タスクID未特定/);
  assert.match(unresolved, /関係未確認/);
  assert.match(unresolved, /参照先不明/);
  assert.doesNotMatch(unresolved, /先行タスクは登録されていません/);
});

test("all neighboring confirmed routes render, including already satisfied outgoing edges", () => {
  const html = pathHTML(task("HUB-021"), frame, catalog, false, renderSelected);
  assert.match(html, /data-focus-task="HUB-024"/);
  assert.match(html, /data-focus-task="HUB-026"/);
  assert.match(html, /充足/);
  assert.equal((html.match(/class="neighbor neighbor-button"/g) || []).length, 2);
});

test("cycle, missing-root, malformed edge, and missing renderer all fail closed", () => {
  const cycle = {
    ...catalog,
    edges: [...edges, {
      id: "edge-candidate-cycle",
      from: "HUB-025",
      to: "HUB-021",
      kind: "prerequisite",
      certainty: "candidate",
      source: "test fixture",
      satisfied: null,
    }],
  };
  assert.equal(buildPrerequisiteGraph(cycle, task("HUB-024")).code, "cycle");
  const blocked = pathHTML(task("HUB-024"), frame, cycle, false, renderSelected);
  assert.match(blocked, /graph-invalid/);
  assert.match(blocked, /HUB-024/);
  assert.doesNotMatch(blocked, /data-focus-task=/);

  const unresolvedOnly = {
    edges: [{ id: "unknown-root", from: null, to: "ONLY", kind: "prerequisite", certainty: "unknown", source: "import", satisfied: null }],
    byId: new Map([["ONLY", { id: "ONLY", code: "ONLY", title: "Only task", edgesKnown: false }]]),
  };
  assert.equal(buildPrerequisiteGraph(unresolvedOnly, unresolvedOnly.byId.get("ONLY")).code, "no-roots");

  const malformed = { ...catalog, edges: [{ ...edges[0], to: "missing-task" }] };
  assert.equal(buildPrerequisiteGraph(malformed, task("HUB-024")).code, "edge-data");
  assert.match(pathHTML(task("HUB-024"), frame, catalog), /graph-invalid/);

  const duplicate = { ...catalog, edges: [...edges, { ...edges[0], id: "duplicate-endpoints" }] };
  assert.equal(buildPrerequisiteGraph(duplicate, task("HUB-024")).code, "duplicate-edge");
});

test("all neighbor text is escaped and repeated task controls keep stable task-based keys", () => {
  const injected = {
    ...catalog,
    byId: new Map(catalog.byId),
    edges: [...edges],
  };
  const source = injected.byId.get("HUB-021");
  injected.byId.set("HUB-021", { ...source, title: "<img src=x>", code: "<root>" });
  const html = pathHTML(task("HUB-024"), frame, injected, true, renderSelected);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /&lt;root&gt;/);
  assert.doesNotMatch(html, /<img src=x>/);
  assert.match(html, /data-focus-key="prerequisite-before-HUB-021"/);
  assert.match(html, /data-compact="true"/);

  const longTitle = "A long task title remains available to the selected task renderer";
  const selected = { ...task("HUB-024"), title: longTitle };
  const selectedHtml = pathHTML(selected, frame, catalog, false, renderSelected);
  assert.ok(selectedHtml.includes(longTitle));
});
