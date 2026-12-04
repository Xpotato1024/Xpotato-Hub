import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {mount} from "./app.mjs";
import {tasks, edges, repositories, demoFrame} from "./demo.mjs";
import {rowHTML, rowLabel, pathHTML, historyHTML} from "./views.mjs";

const shell = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const frame = demoFrame(0);
const task = id => tasks.find(t => t.id === id);
const catalog = {edges, byId:new Map(tasks.map(t => [t.id, t])), repos:new Map(repositories.map(repo => [repo.id, repo]))};

// A narrow adapter for the DOM calls made by mount. No layout or browser engine.
class Element extends EventTarget {
  constructor(doc) {
    super();
    this.doc = doc;
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.innerHTML = "";
    this.value = "";
  }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
  replaceChildren(...items) { this.children = items; }
  append(item) { this.children.push(item); }
  focus() { this.doc.activeElement = this; }
  fire(type) { this.dispatchEvent(new Event(type)); }
}

function openView(mobile = false) {
  const doc = new EventTarget();
  const elements = new Map(Array.from(shell.matchAll(/ id="([^"]+)"/g), ([,id]) => [id, new Element(doc)]));
  const get = id => elements.get(id);
  doc.createElement = () => new Element(doc);
  doc.getElementById = get;
  doc.hidden = false;
  let now = 0;
  let interval;
  const win = {
    performance:{now:() => now}, matchMedia:() => ({matches:mobile}),
    setInterval:fn => { interval = fn; return 1; }, clearInterval:() => { interval = undefined; },
  };
  const stop = mount(doc, win);
  return {doc, get, stop, at(s) { now = s * 1000; interval?.(); }};
}

test("document opens in Japanese with a permanent demo label, nearby progress and dependency views", () => {
  assert.match(shell, /<html lang="ja">/);
  assert.match(shell, /class="demo-label">合成デモ/);
  assert.doesNotMatch(shell, /<(?:script|link)[^>]+(?:src|href)="https?:/);
  const {get, stop} = openView();
  assert.equal(get("page-name").textContent, "進捗");
  assert.equal(get("progress").hidden, false);
  assert.equal(get("nav").children[0].attributes.get("aria-current"), "page");
  assert.match(get("nav").children[1].innerHTML, /依存関係/);
  const first = get("task-list").children[0];
  assert.match(first.innerHTML, /作業中/);
  assert.match(first.innerHTML, /LLM-01/);
  assert.match(first.innerHTML, /最終観測/);
  assert.ok(get("history").hidden);
  stop();
});

test("focused route includes explicit evidence in order and excludes unrelated work", () => {
  const path = pathHTML(task("HUB-024"), frame, catalog);
  assert.ok(path.indexOf("HUB-021") < path.indexOf("HUB-024"));
  assert.ok(path.indexOf("HUB-024") < path.lastIndexOf("HUB-025"));
  assert.match(path, /充足/);
  assert.match(path, /出典/);
  assert.doesNotMatch(path, /VIEW-012|HUB-026/);
  const waiting = pathHTML(task("HUB-025"), frame, catalog);
  assert.match(waiting, /HUB-024/);
  assert.match(waiting, /完了待ち/);
});

test("unmapped edge does not assert a blocker, and no-coverage is distinct from no recorded edges", () => {
  const unknown = pathHTML(task("HUB-028"), frame, catalog);
  assert.match(unknown, /参照先不明/);
  assert.match(unknown, /未確認/);
  assert.match(unknown, /充足不明/);
  assert.doesNotMatch(unknown, /完了待ち|先行タスクなし/);
  assert.match(pathHTML(task("VIEW-012"), frame, catalog), /登録された先行タスクなし/);
});

test("project controls filter both work and history and preserve task selection across views", () => {
  const {get, stop} = openView();
  const project = get("project");
  const nav = get("nav").children;
  const select = value => { project.value = value; project.fire("change"); };
  select("viewer");
  assert.deepEqual(new Set(get("task-list").children.map(el => el.dataset.task)),
    new Set(tasks.filter(task => task.projectId === "viewer").map(task => task.id)));
  nav[2].fire("click");
  assert.doesNotMatch(get("review-list").innerHTML, /HUB-0/);
  select("*");
  assert.match(get("review-list").innerHTML, /HUB-021/);
  nav[1].fire("click");
  get("path-task").value = "HUB-025";
  get("path-task").fire("change");
  nav[0].fire("click");
  assert.equal(get("task-list").children.find(el => el.dataset.task === "HUB-025").attributes.get("aria-pressed"), "true");
  assert.match(get("preview").innerHTML, /完了待ち/);
  stop();
});

test("a live tick keeps the selected row, DOM identity, order and keyboard focus", () => {
  const {get, at, doc, stop} = openView();
  const original = [...get("task-list").children];
  const selected = original.find(el => el.dataset.task === "HUB-026");
  selected.focus();
  selected.fire("click");
  const startHTML = selected.innerHTML;
  at(80);
  assert.notEqual(selected.innerHTML, startHTML);
  assert.equal(doc.activeElement, selected);
  assert.equal(selected.attributes.get("aria-pressed"), "true");
  assert.equal(get("path-task").value, "HUB-026");
  original.forEach((row, index) => assert.equal(get("task-list").children[index], row));
  stop();
});

test("one compact-screen row tap opens its prerequisite and clock updates retain detail selection", () => {
  const {get, doc, at, stop} = openView(true);
  get("task-list").children.find(el => el.dataset.task === "HUB-025").fire("click");
  assert.equal(get("page-name").textContent, "依存関係");
  assert.equal(get("path-task").value, "HUB-025");
  assert.match(get("full-path").innerHTML, /HUB-024/);
  get("path-task").focus();
  at(125);
  assert.equal(doc.activeElement, get("path-task"));
  assert.equal(get("path-task").value, "HUB-025");
  stop();
});

test("pause freezes demo time, resume advances from there, a hidden tab catches up on return", () => {
  const {get, doc, at, stop} = openView();
  at(5);
  const before = get("clock-time").textContent;
  get("clock-toggle").fire("click");
  at(10);
  assert.equal(get("clock-time").textContent, before);
  get("clock-toggle").fire("click");
  at(11);
  assert.equal(get("clock-time").textContent, "09:00:06");
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  at(21);
  assert.equal(get("clock-time").textContent, "09:00:06");
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(get("clock-time").textContent, "09:00:16");
  stop();
});

test("renders literal text safely and keeps historical CI outside activity rows", () => {
  const literal = {...task("HUB-021"), title:"<task & repo>"};
  const row = rowHTML(literal, frame, "repo", "");
  assert.match(row, /&lt;task &amp; repo&gt;/);
  assert.match(row, /不明\/未接続/);
  assert.doesNotMatch(row, /CI 成功/);
  const history = historyHTML([literal], frame, new Map());
  assert.equal(history.count, 1);
  assert.match(history.html, /CI 成功/);
  assert.match(rowHTML(task("HUB-027"), frame, "repo", ""), /前回/);
  assert.match(rowHTML(task("HUB-025"), frame, "repo", ""), /計画の更新/);
});


test("layout shell exposes stable list context and keyboard-scrollable detail", () => {
  assert.match(shell, /id="list-repo"/);
  assert.match(shell, /id="full-path" class="full-path" role="region"[^>]*tabindex="0"/);
});

test("list rows reserve two runner slots and full detail includes every run", () => {
  const current = task("HUB-024");
  const later = demoFrame(80);
  const row = rowHTML(current, later, "project-overview", "");
  const slotCount = [...row.matchAll(/class="run-slot"/g)].length;
  assert.equal(slotCount, 2);
  assert.match(row, /class="ci-slot ci-signal"/);
  const detail = pathHTML(current, later, catalog);
  for (const runId of ["run-hub024-llm-01", "run-hub024-ws-01", "run-hub024-cloud-01"]) {
    assert.ok(detail.includes(runId), "missing full-detail run " + runId);
  }
  assert.match(detail, /class="stage-content"/);
});

test("same-project #122 tasks keep their repository identity and explicit edge reason", () => {
  const sim = task("task:viewer:sim:pr:122");
  const device = task("task:viewer:device:pr:122");
  const paper = task("task:viewer:paper:pr:126");
  assert.ok(sim && device && paper);
  assert.notEqual(sim.id, device.id);
  assert.equal(sim.code, device.code);
  const simRow = rowHTML(sim, frame, "Sim", "");
  const deviceRow = rowHTML(device, frame, "Device", "");
  assert.match(simRow, /#122/);
  assert.match(simRow, /Sim/);
  assert.match(deviceRow, /#122/);
  assert.match(deviceRow, /Device/);
  const detail = pathHTML(paper, frame, catalog);
  assert.match(detail, /Sim · PR #122 → Paper #126/);
  assert.match(detail, /Sim の検証結果が確定してから Paper の測定条件を更新する。/);
});

test("Actions can run without inventing a Sim runner, while focus remains on the same row", () => {
  const {get, doc, at, stop} = openView();
  const project = get("project");
  project.value = "viewer";
  project.fire("change");
  const simId = "task:viewer:sim:pr:122";
  const deviceId = "task:viewer:device:pr:122";
  const simRow = get("task-list").children.find(row => row.dataset.task === simId);
  const deviceRow = get("task-list").children.find(row => row.dataset.task === deviceId);
  assert.ok(simRow && deviceRow);
  simRow.focus();
  simRow.fire("click");
  at(40);
  assert.equal(doc.activeElement, simRow);
  assert.equal(simRow.attributes.get("aria-pressed"), "true");
  assert.match(simRow.innerHTML, /GitHub Actions 最終記録 · CI 実行中/);
  assert.doesNotMatch(simRow.innerHTML, /class="status active"/);
  assert.doesNotMatch(simRow.innerHTML, /LLM-01|WS-01|クラウド/);
  assert.match(deviceRow.innerHTML, /class="status active"/);
  assert.match(deviceRow.innerHTML, /Device/);
  assert.match(simRow.attributes.get("aria-label"), /Sim \/ #122/);
  stop();
});

test("long task text stays available to assistive labels and selected details", () => {
  const longTitle = "Long task title with evidence and context ".repeat(12);
  const selected = {...task("task:viewer:paper:pr:126"), title:longTitle};
  const row = rowHTML(selected, frame, "Paper", "");
  assert.ok(row.includes(longTitle));
  const detail = pathHTML(selected, frame, catalog);
  assert.ok(detail.includes(longTitle));
});
