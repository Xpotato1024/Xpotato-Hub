import assert from "node:assert/strict";
import {test} from "node:test";
import {prepareFrame, readTask} from "./progress.mjs";
import {readMapRoute} from "./map-route.mjs";
import {reviewEntry} from "./review-route.mjs";
import {readWorkRoute, readWorkRows, workLocation} from "./work.mjs";
import {demoFrame, projects, tasks} from "../demo.mjs";
import {indexProjects, projectKey} from "../domain/project-origin.mjs";
import {projectNameHTML} from "../ui/project-label.mjs";

const route = search => readWorkRoute(new URLSearchParams(search));
const rows = search => readWorkRows(route(search));
const params = href => new URL(href, "http://localhost/project/").searchParams;

test("判断待ちは明示された合成レビューのみ。詳細と Sim レビューが既存の入口で解決する", () => {
  const attention = rows("view=attention");
  assert.deepEqual(attention.map(row => row.id), ["HUB-027", "task:viewer:sim:pr:122"]);
  assert.equal(rows("view=search&q=HUB-028").length, 1);
  assert.deepEqual(rows("view=attention&project=hub").map(row => row.id), ["HUB-027"]);
  for (const row of attention) {
    assert.ok(row.decision.question && row.decision.nextAction);
    assert.deepEqual(readMapRoute(params(row.detailHref), tasks, projects), {
      project: row.projectId, task: row.id, view: "overview", mode: "task",
    });
  }
  const frame = prepareFrame(demoFrame(0), tasks);
  const entry = reviewEntry(params(attention[1].reviewHref), tasks, task => readTask(frame, task).review);
  assert.equal(entry.source.id, attention[1].id);
  assert.equal(entry.route.fixture, "sim");
  assert.ok(entry.target);
});

test("プロジェクト別のタスク件数と概要リンクを元のカタログから作る", () => {
  const catalog = rows("view=projects");
  assert.deepEqual(catalog.map(row => [row.project.name, row.count]), [["Xpotato Hub", 6], ["実験レポート", 4]]);
  assert.deepEqual(catalog.map(row => row.project.origin.kind), ["github-project-v2", "hub"]);
  const [viewer] = rows("view=projects&project=viewer");
  assert.deepEqual(readMapRoute(params(viewer.href), tasks, projects), {
    project: "viewer", task: "VIEW-012", view: "overview", mode: "branch",
  });
  assert.deepEqual(rows("view=projects&project="), []);
});

test("同名、改名、出典不明を ID で区別し、同じ ProjectV2 の重複を拒否する", () => {
  const [github, hub] = projects;
  const renamed = {...github, name: hub.name};
  assert.equal(projectKey(renamed), projectKey(github));
  assert.notEqual(projectKey(renamed), projectKey(hub));
  const distinct = {...renamed, id: "other", origin: {...github.origin, nodeId: "fixture-other"}};
  assert.equal(indexProjects([renamed, hub, distinct]).size, 3);
  assert.throws(() => indexProjects([github, {...renamed, id: "other"}]), /Duplicate project identity/);
  assert.throws(() => indexProjects([github, {...hub, id: github.id}]), /Duplicate project identity/);

  const unknown = {...github, origin: {kind: "github-project-v2"}};
  assert.equal(projectKey(unknown), null);
  assert.doesNotMatch(projectNameHTML(unknown), /<svg/);
  assert.doesNotMatch(projectNameHTML({...hub, repository: "fixture/fixture"}), /<svg/);
  assert.match(projectNameHTML({...github, name: "<img>"}), /^&lt;img&gt;<svg[^>]+aria-hidden="true".*GitHub Projects/);
  assert.equal(rows("view=search&project=hub&q=HUB-026")[0].project, github);
});

test("題名・ID・プロジェクト・行動を検索し、複数語とプロジェクトの絞り込みを併用する", () => {
  assert.equal(rows("view=search").length, tasks.length);
  assert.deepEqual(rows("view=search&q=同期確認+hub-026").map(row => row.id), ["HUB-026"]);
  assert.equal(rows("view=search&q=実験レポート").length, 4);
  assert.equal(rows("view=search&project=viewer&q=実験レポート+＃１２２").length, 2);
  assert.deepEqual(rows("view=search&project=viewer&q=模擬レビュー").map(row => row.id), ["task:viewer:sim:pr:122"]);
  assert.deepEqual(rows("view=search&project=hub&q=再生確認"), []);
});

test("URL の画面・検索・許可済み ID を復元し、不明な ID は結果を広げない", () => {
  const bookmarked = route("view=search&project=viewer,../../management&q=%20Sim+%26+Device%20");
  assert.deepEqual(bookmarked, {view: "search", project: "viewer", query: "Sim & Device"});
  assert.deepEqual(readWorkRoute(params(workLocation(bookmarked))), bookmarked);
  assert.equal(workLocation(route("view=constructor&project=../../management")), "./work.html?view=attention&project=");
  assert.deepEqual(rows("view=search&project=../../management"), []);
  assert.equal(route("view=search&q=" + "い".repeat(150)).query.length, 120);
});
