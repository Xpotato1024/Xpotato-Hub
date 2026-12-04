import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {mount} from "./app.mjs";
import {tasks, edges, projects, repositories, demoFrame} from "./demo.mjs";
import {rowHTML, rowLabel, pathHTML, historyHTML, agentMapHTML} from "./views.mjs";
import {readTask} from "./application/progress.mjs";
import {mapLocation, reviewEntry, reviewLocation, reviewRoute} from "./application/review-route.mjs";
import {readMapRoute} from "./application/map-route.mjs";
import {showReviewContext} from "./ui/review-context.mjs";
import {openReviewPage} from "./review.mjs";
import {createHost, findAction, findAnyAction, findAncestorTag} from "./simulation/ui/fake-dom.mjs";
import {updatePanel} from "./ui/panel.mjs";

const shell = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const frame = demoFrame(0);
const task = id => tasks.find(t => t.id === id);
const catalog = {edges, byId:new Map(tasks.map(t => [t.id, t])), repos:new Map(repositories.map(repo => [repo.id, repo]))};

// A narrow adapter for the DOM calls made by mount. No layout or browser engine.
class Element extends EventTarget {
  constructor(doc) {
    super();
    this.doc = doc;
    this.ownerDocument = doc;
    this.id = "";
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.clientWidth = 100;
    this.clientHeight = 40;
    this.clientLeft = 0;
    this.clientTop = 0;
    this.scrollLeft = 0;
    this.scrollTop = 0;
    this.style = {setProperty(name, value) { this[name] = value; }};
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      contains: name => classes.has(name),
      remove: name => classes.delete(name),
    };
    this.innerHTML = "";
    this.value = "";
  }
  setAttribute(name, value) {
    const text = String(value);
    this.attributes.set(name, text);
    if (name === "id") this.id = text;
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  get href() { return this.getAttribute("href") ?? ""; }
  set href(value) { this.setAttribute("href", value); }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "id") this.id = "";
  }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  append(...items) { for (const item of items) { this.children.push(item); item.parentNode = this; } }
  before(item) {
    const siblings = this.parentNode.children;
    siblings.splice(siblings.indexOf(this), 0, item);
    item.parentNode = this.parentNode;
  }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(item => item !== this); }
  getBoundingClientRect() { return {left:0, top:0, right:100, bottom:40, width:100, height:40}; }
  contains(item) { return this === item || this.children.some(child => child.contains(item)); }
  querySelectorAll(selector) {
    const descendants = this.children.flatMap(child => [child, ...child.querySelectorAll("*")]);
    if (selector === "*") return descendants;
    if (selector === "[data-focus-key]") return descendants.filter(element => element.dataset.focusKey);
    if (selector === ".selected-node") return descendants.filter(element => element.classList.contains("selected-node"));
    return [];
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  focus() { this.doc.activeElement = this; }
  scrollIntoView(options) { this.scrollOptions = options; }
  fire(type) {
    const event = new Event(type, {bubbles:true, cancelable:true});
    if (type === "click") {
      for (const [key, value] of Object.entries({button:0, metaKey:false, ctrlKey:false, shiftKey:false, altKey:false})) {
        Object.defineProperty(event, key, {value});
      }
    }
    this.dispatchEvent(event);
    return event;
  }
}

function openView(mobile = false, target = "", {state = null, localStorage = new Map(), sessionStorage = new Map()} = {}) {
  const doc = new EventTarget();
  const elements = new Map(Array.from(shell.matchAll(/ id="([^"]+)"/g), ([,id]) => {
    const element = new Element(doc);
    element.id = id;
    element.attributes.set("id", id);
    return [id, element];
  }));
  const get = id => elements.get(id);
  doc.createElement = () => new Element(doc);
  doc.createElementNS = () => new Element(doc);
  doc.getElementById = get;
  const attach = (parent, ...children) => get(parent).append(...children.map(get));
  attach("progress", "branch-view", "summary", "list-view");
  attach("branch-view", "branch-plot", "branch-selection", "task-progress", "task-agents", "branch-review", "branch-detail");
  attach("list-view", "task-list", "preview-review", "preview");
  attach("relations", "path-task", "selected-review", "full-path");
  attach("agents", "agent-map");
  attach("history", "review-list");
  doc.querySelectorAll = selector => {
    const all = new Set(elements.values());
    const collect = element => {
      for (const child of element.children) {
        all.add(child);
        collect(child);
      }
    };
    for (const element of elements.values()) collect(element);
    if (selector === "[data-focus-key]") return [...all].filter(element => element.dataset.focusKey);
    return [];
  };
  doc.hidden = false;
  let now = 0;
  let interval;
  let nextTimeout = 0;
  const pendingTimeouts = new Set();
  let currentURL = new URL(target || "/", "http://localhost/");
  const entries = [{url:currentURL.href, state}];
  let historyIndex = 0;
  const scrollCalls = [];
  let scrollY = 0;
  let scrollX = 0;
  const location = {};
  for (const key of ["href", "origin", "pathname", "search", "hash"]) {
    Object.defineProperty(location, key, {
      get:() => currentURL[key],
      set:value => {
        if (key === "origin") return;
        currentURL = new URL(String(value), currentURL);
        entries[historyIndex].url = currentURL.href;
      },
    });
  }
  const setCurrent = entry => {
    currentURL = new URL(entry.url);
  };
  const dispatchPopState = () => {
    const event = new Event("popstate");
    Object.defineProperty(event, "state", {value:entries[historyIndex].state});
    win.dispatchEvent(event);
  };
  const moveHistory = offset => {
    const next = Math.max(0, Math.min(entries.length - 1, historyIndex + offset));
    if (next === historyIndex) return;
    historyIndex = next;
    setCurrent(entries[historyIndex]);
    dispatchPopState();
  };
  const events = new EventTarget();
  const win = {
    getComputedStyle:() => ({paddingLeft:"0", paddingRight:"0", paddingTop:"0", paddingBottom:"0"}),
    addEventListener:events.addEventListener.bind(events),
    removeEventListener:events.removeEventListener.bind(events),
    dispatchEvent:events.dispatchEvent.bind(events),
    location,
    localStorage:{
      getItem:key => localStorage.get(key) ?? null,
      setItem:(key, value) => localStorage.set(key, String(value)),
      removeItem:key => localStorage.delete(key),
    },
    sessionStorage:{
      getItem:key => sessionStorage.get(key) ?? null,
      setItem:(key, value) => sessionStorage.set(key, String(value)),
      removeItem:key => sessionStorage.delete(key),
    },
    history:{
      get state() { return entries[historyIndex].state; },
      get length() { return entries.length; },
      pushState(nextState, _title, href) {
        currentURL = new URL(href, currentURL);
        entries.splice(historyIndex + 1);
        entries.push({url:currentURL.href, state:nextState});
        historyIndex = entries.length - 1;
      },
      replaceState(nextState, _title, href) {
        if (href !== undefined && href !== null) currentURL = new URL(href, currentURL);
        entries[historyIndex] = {url:currentURL.href, state:nextState};
      },
      go:moveHistory,
      back:() => moveHistory(-1),
      forward:() => moveHistory(1),
    },
    performance:{now:() => now}, matchMedia:() => ({matches:mobile}),
    get scrollY() { return scrollY; },
    get scrollX() { return scrollX; },
    scrollTo:(...args) => {
      scrollCalls.push(args);
      if (args.length === 1 && typeof args[0] === "object") {
        scrollX = args[0].left ?? scrollX;
        scrollY = args[0].top ?? scrollY;
      } else {
        scrollX = args[0] ?? scrollX;
        scrollY = args[1] ?? scrollY;
      }
    },
    setTimeout:_fn => { const id = ++nextTimeout; pendingTimeouts.add(id); return id; },
    clearTimeout:id => pendingTimeouts.delete(id),
    setInterval:fn => { interval = fn; return 1; }, clearInterval:() => { interval = undefined; },
  };
  doc.defaultView = win;
  const stop = mount(doc, win);
  return {doc, get, stop, win, entries, scrollCalls, localStorage, sessionStorage, at(s) { now = s * 1000; interval?.(); }};
}

function reviewBackHref(reviewHref) {
  const controls = new Map(["back-to-map", "review-context", "sample-link"]
    .map(id => [id, {hidden:true}]));
  const doc = {getElementById:id => controls.get(id)};
  showReviewContext(doc, new URL(reviewHref, "http://localhost/").search);
  return controls.get("back-to-map").href;
}

test("branch nodes select canonical tasks, retain focus on ticks, and share selection with list and review", () => {
  const {get, doc, at, stop, win, sessionStorage} = openView(true);
  const descendants = element => element.children.flatMap(child => [child, ...descendants(child)]);
  const find = id => descendants(get("branch-plot")).find(node => node.dataset.branchTask === id);
  const project = get("project");
  get("nav").children.find(link => link.dataset.page === "overview").fire("click");
  assert.equal(get("branch-view").hidden, false);
  assert.equal(get("list-view").hidden, true);
  const zoomButton = (view, action) => descendants(view("branch-view")).find(button => button.dataset.zoom === action);
  const node = find("HUB-026");
  node.fire("click");
  const active = find("HUB-024");
  assert.match(active.attributes.get("aria-label"), /Codex.*LLM-01/s);
  assert.match(active.attributes.get("aria-label"), /Claude.*WS-01/s);
  at(30);
  assert.match(active.attributes.get("aria-label"), /作業中/);
  assert.match(active.attributes.get("aria-label"), /接続途絶|切断/);
  at(80);
  assert.match(active.attributes.get("aria-label"), /Gemini.*クラウド/s);
  assert.match(active.attributes.get("aria-label"), /Claude/);
  assert.equal(find("HUB-026"), node);
  assert.equal(doc.activeElement, node);
  assert.equal(node.attributes.get("aria-pressed"), "true");
  assert.match(get("branch-detail").innerHTML, /HUB-021/);
  get("nav").children.find(link => link.dataset.page === "progress").fire("click");
  assert.equal(get("task-list").children.find(row => row.dataset.task === "HUB-026").attributes.get("aria-pressed"), "true");
  get("nav").children.find(link => link.dataset.page === "overview").fire("click");
  project.value = "viewer";
  project.fire("change");
  const device = "task:viewer:device:pr:122";
  find(device).fire("click");
  assert.equal(find("HUB-026"), undefined);
  const href = get("branch-review").attributes.get("href");
  const destination = new URL(href, "http://localhost").searchParams;
  assert.equal(destination.get("repo"), "repo:viewer:device");
  assert.equal(destination.get("view"), "overview");
  assert.equal(destination.get("mode"), "branch");
  zoomButton(get, "in").fire("click");
  assert.equal(zoomButton(get, "reset").textContent, "125%");
  at(85);
  assert.equal(zoomButton(get, "reset").textContent, "125%");
  get("branch-review").fire("click");
  const backHref = reviewBackHref(href);
  const back = openView(true, backHref, {sessionStorage});
  assert.equal(back.get("project").value, "viewer");
  assert.equal(back.get("path-task").value, device);
  assert.equal(back.get("branch-view").hidden, false);
  assert.equal(back.doc.activeElement, back.get("branch-review"));
  assert.equal(zoomButton(back.get, "reset").textContent, "125%");
  project.value = "hub";
  project.fire("change");
  assert.equal(zoomButton(get, "reset").textContent, "100%");
  assert.equal(get("path-task").value, "HUB-026");
  const paths = descendants(get("branch-plot")).filter(node => node.dataset.to);
  assert.deepEqual(paths.map(path => [path.dataset.from, path.dataset.to]).sort(), edges
    .filter(edge => edge.to.startsWith("HUB-")).map(edge => [edge.from ?? "", edge.to]).sort());
  back.stop();
  stop();
});

test("map links encode the selected canonical PR and restore the originating view and focus", () => {
  for (const mobile of [false, true]) {
    const map = openView(mobile);
    const project = map.get("project");
    project.value = "*";
    project.fire("change");
    const id = "task:viewer:device:pr:122";
    map.get("task-list").children.find(button => button.dataset.task === id).fire("click");
    const linkId = mobile ? "selected-review" : "preview-review";
    const link = map.get(linkId);
    const destination = new URL(link.attributes.get("href"), "http://localhost/");
    assert.equal(destination.pathname, "/review.html");
    assert.equal(destination.searchParams.get("repo"), "repo:viewer:device");
    assert.equal(destination.searchParams.get("pr"), "122");
    assert.equal(destination.searchParams.get("task"), id);
    link.fire("click");
    const backHref = reviewBackHref(link.attributes.get("href"));
    const returned = openView(mobile, backHref, {sessionStorage:map.sessionStorage});
    assert.equal(returned.get("project").value, "*");
    assert.equal(returned.get("path-task").value, id);
    assert.equal(returned.doc.activeElement, returned.get(linkId));
    assert.equal(returned.get(mobile ? "relations" : "progress").hidden, false);
    returned.stop();
    map.stop();
  }
});

test("review return on a compact progress page focuses the selected row", () => {
  const taskId = "task:viewer:sim:pr:122";
  const map = openView(true, `?project=viewer&view=progress&task=${encodeURIComponent(taskId)}`);
  const link = map.get("preview-review");
  assert.equal(link.hidden, false);
  link.fire("click");
  const backHref = reviewBackHref(link.href);
  assert.equal(new URL(backHref, "http://localhost/").hash, "#preview-review");
  const returned = openView(true, backHref, {sessionStorage:map.sessionStorage});
  const selected = returned.get("task-list").children.find(row => row.dataset.task === taskId);
  assert.equal(returned.get("list-view").hidden, false);
  assert.equal(returned.doc.activeElement, selected);
  returned.stop();
  map.stop();
});

test("unsupported and mismatched bookmarks require an explicit independent example", () => {
  const query = new URLSearchParams({task: "VIEW-012", project: "viewer", view: "relations",
    repo: "repo-viewer", pr: "122"});
  const resolve = params => reviewEntry(params, tasks, item => readTask(frame, item).review);
  const fallback = resolve(query);
  assert.equal(fallback.target, null);
  assert.equal(fallback.route.repositoryId, "repo-viewer");
  const example = resolve(new URL(fallback.sampleHref, "http://localhost/").searchParams);
  assert.equal(example.target.repositoryId, "repo:viewer:sim");
  assert.equal(example.example, true);
  assert.equal(example.back, fallback.back);
  const controls = new Map(["back-to-map", "review-context", "sample-link"].map(id => [id, {hidden: true}]));
  const doc = {getElementById: id => controls.get(id)};
  assert.equal(showReviewContext(doc, query.toString()), null);
  assert.match(controls.get("review-context").textContent, /record-viewer #122/);
  assert.equal(controls.get("sample-link").hidden, false);
  const sample = new URL(controls.get("sample-link").href, "http://localhost/");
  assert.equal(showReviewContext(doc, sample.search).repositoryId, "repo:viewer:sim");
  assert.match(controls.get("review-context").textContent, /独立した公開サンプル/);
  assert.equal(controls.get("back-to-map").href, fallback.back + "#selected-review");
  query.set("repo", "repo:viewer:sim");
  assert.equal(resolve(query).target, null);
  assert.equal(resolve(query).route, null);
});

test("branch review and independent example preserve the chosen map without changing PR identity", () => {
  for (const id of ["task:viewer:sim:pr:122", "task:viewer:device:pr:122", "VIEW-012"]) {
    const selected = task(id);
    const record = item => readTask(frame, item).review;
    const route = reviewRoute(selected, record(selected));
    const query = new URL(reviewLocation(route, id, "*", "overview", "branch"), "http://localhost").searchParams;
    const entry = reviewEntry(query, tasks, record);
    assert.equal(entry.source.id, id);
    assert.equal(entry.route.repositoryId, selected.repositoryId);
    assert.equal(entry.back, mapLocation(id, "*", "overview", "branch"));
    assert.equal(new URL(entry.back, "http://localhost").searchParams.get("view"), "overview");
    assert.equal(new URL(entry.back, "http://localhost").searchParams.get("mode"), "branch");
    if (!route.fixture) {
      assert.equal(entry.target, null);
      const sample = reviewEntry(new URL(entry.sampleHref, "http://localhost").searchParams, tasks, record);
      assert.equal(sample.back, entry.back);
      assert.equal(sample.example, true);
    }
  }
});

test("the selected map PR completes a revision through the mounted review page and returns to the map", () => {
  const map = openView(true);
  const project = map.get("project");
  project.value = "viewer";
  project.fire("change");
  const taskId = "task:viewer:sim:pr:122";
  map.get("task-list").children.find(row => row.dataset.task === taskId).fire("click");
  const href = map.get("selected-review").attributes.get("href");
  const {doc, host} = createHost();
  const controls = new Map(["review-context", "review-fallback", "sample-link", "back-to-map"]
    .map(id => [id, doc.createElement("div")]));
  controls.set("review-lab", host);
  doc.getElementById = id => controls.get(id);
  const lab = openReviewPage(doc, new URL(href, "http://localhost/").search);
  const click = key => {
    const action = findAction(host, key);
    assert.ok(action && !action.disabled, "expected enabled " + key);
    action.focus();
    action.click();
  };
  const open = key => {
    const disclosure = findAncestorTag(findAnyAction(host, key), "details");
    assert.ok(disclosure, key + " disclosure");
    disclosure.open = true;
  };
  const completeOutputs = () => {
    assert.ok(findAction(host, "join").disabled);
    click("publish-codex");
    assert.ok(findAction(host, "join").disabled);
    click("publish-claude");
    click("join");
  };
  assert.ok(lab);
  completeOutputs();
  click("send");
  assert.match(host.textContent, /送信直後 · 未達/);
  click("ack");
  assert.match(host.textContent, /模擬受領済み/);
  click("changes");
  click("revise");
  assert.ok(findAction(host, "approve").disabled);
  click("refresh");
  click("review");
  open("ci-pass");
  click("ci-pass");
  click("approve");
  completeOutputs();
  open("merge");
  assert.ok(findAction(host, "merge").disabled);
  click("permit");
  click("merge");
  assert.match(host.textContent, /r2 のレビュー演習が完了/);
  click("back");
  assert.match(host.textContent, /履歴を再生中/);
  click("latest");
  click("reset");
  assert.ok(findAction(host, "send"));
  assert.match(host.textContent, /Sim #122 · 表示 r1/);
  lab.unmount();
  const returnUrl = controls.get("back-to-map").href;
  const returned = openView(true, returnUrl, {sessionStorage:map.sessionStorage});
  assert.equal(returned.get("path-task").value, taskId);
  assert.equal(returned.doc.activeElement, returned.get("selected-review"));
  returned.stop();
  map.stop();
});

test("document opens on the overview and exposes distinct primary and secondary navigation", () => {
  assert.match(shell, /<html lang="ja">/);
  assert.match(shell, /class="demo-label">合成デモ/);
  assert.doesNotMatch(shell, /<(?:script|link)[^>]+(?:src|href)="https?:/);
  const {get, stop} = openView();
  const primary = get("nav").children;
  const secondary = get("secondary-nav").children;
  assert.deepEqual(primary.map(link => link.dataset.page), ["overview", "progress", "agents"]);
  assert.deepEqual(secondary.map(link => link.dataset.page), ["relations", "history"]);
  assert.equal(primary.find(link => link.dataset.page === "overview").getAttribute("aria-current"), "page");
  assert.ok(secondary.every(link => link.getAttribute("aria-current") === null));
  assert.doesNotMatch(shell, /id="mode-(?:list|branch)"/);
  assert.equal(get("progress").hidden, false);
  assert.equal(get("list-view").hidden, true);
  assert.equal(get("branch-view").hidden, false);
  primary.find(link => link.dataset.page === "progress").fire("click");
  const first = get("task-list").children[0];
  assert.match(first.innerHTML, /作業中/);
  assert.match(first.innerHTML, /LLM-01/);
  assert.match(first.attributes.get("aria-label"), /最終(?:確認|観測)/);
  assert.ok(get("history").hidden);
  stop();
});

test("map route precedence keeps bare URLs on overview and accepts the legacy branch route", () => {
  const resolve = search => readMapRoute(new URLSearchParams(search), tasks, projects);
  const bare = resolve("");
  assert.equal(bare.view, "overview");
  assert.equal(bare.mode, "branch");
  assert.equal(bare.scope, "project");
  assert.ok(bare.task);

  const stored = new Map([["view", "progress"], ["mode", "list"]]);
  const plain = openView(false, "", {state:{view:"progress", mode:"list"}, localStorage:stored, sessionStorage:stored});
  assert.equal(plain.get("branch-view").hidden, false);
  assert.equal(plain.get("list-view").hidden, true);
  plain.stop();

  assert.equal(resolve("mode=list").view, "progress");
  assert.equal(resolve("view=overview&mode=branch").view, "overview");
  assert.equal(resolve("view=progress").view, "progress");
  assert.equal(resolve("view=progress&mode=branch").view, "overview");
  for (const view of ["relations", "history", "agents"]) {
    assert.equal(resolve(`view=${view}&mode=branch`).view, view);
  }
});

test("direct overview task links focus and reveal the canonical node without scrolling the document", () => {
  const deep = openView(false, "?project=hub&view=overview&mode=branch&task=HUB-024");
  assert.equal(deep.get("branch-view").hidden, false);
  assert.equal(deep.doc.activeElement.dataset.branchTask, "HUB-024");
  assert.deepEqual(deep.scrollCalls, []);

  deep.get("nav").children.find(link => link.dataset.page === "progress").fire("click");
  deep.get("nav").children.find(link => link.dataset.page === "overview").fire("click");
  assert.equal(deep.doc.activeElement.dataset.branchTask, "HUB-024");
  deep.stop();
});

test("task links filter one canonical item while primary navigation restores project scope", () => {
  const {get, win, doc, stop} = openView();
  const project = get("project");
  project.value = "viewer";
  project.fire("change");
  const taskId = get("path-task").value;

  get("task-progress").focus();
  get("task-progress").fire("click");
  let query = new URLSearchParams(win.location.search);
  assert.equal(query.get("view"), "progress");
  assert.equal(query.get("project"), "viewer");
  assert.equal(query.get("task"), taskId);
  assert.equal(query.get("scope"), "task");
  assert.equal(get("task-list").children.length, 1);
  assert.equal(get("detail-scope").value, "task");
  win.history.back();
  assert.equal(get("branch-view").hidden, false);
  assert.equal(doc.activeElement, get("task-progress"));
  get("task-progress").fire("click");

  get("nav").children.find(link => link.dataset.page === "agents").fire("click");
  query = new URLSearchParams(win.location.search);
  assert.equal(query.get("view"), "agents");
  assert.equal(query.get("task"), taskId);
  assert.equal(query.has("scope"), false);
  assert.equal(get("agent-map").innerHTML.includes(taskId), true);
  assert.ok(get("agent-map").innerHTML.includes("task:viewer:"));

  get("nav").children.find(link => link.dataset.page === "overview").fire("click");
  query = new URLSearchParams(win.location.search);
  assert.equal(query.get("view"), "overview");
  assert.equal(query.get("mode"), "branch");
  assert.equal(query.get("task"), taskId);
  get("task-agents").focus();
  get("task-agents").fire("click");
  query = new URLSearchParams(win.location.search);
  assert.equal(query.get("view"), "agents");
  assert.equal(query.get("scope"), "task");
  assert.equal(query.get("task"), taskId);
  assert.equal(get("agent-map").innerHTML.includes(taskId), true);
  win.history.back();
  assert.equal(get("branch-view").hidden, false);
  assert.equal(doc.activeElement, get("task-agents"));
  get("task-agents").fire("click");

  get("nav").children.find(link => link.dataset.page === "progress").fire("click");
  query = new URLSearchParams(win.location.search);
  assert.equal(query.get("view"), "progress");
  assert.equal(query.has("scope"), false);
  assert.equal(query.get("task"), taskId);
  assert.equal(get("task-list").children.length, tasks.filter(item => item.projectId === "viewer").length);
  stop();
});

test("zero-run task scope stays local and the scope selector restores project and task routes", () => {
  const taskId = "HUB-028";
  const selected = task(taskId);
  assert.equal(selected.projectId, "hub");
  assert.equal(readTask(frame, selected).activity.runs.length, 0);
  const {get, win, stop} = openView(false,
    `?project=hub&view=agents&task=${taskId}&scope=task`);
  const params = () => new URLSearchParams(win.location.search);
  const setScope = value => {
    get("detail-scope").value = value;
    get("detail-scope").fire("change");
  };
  const taskOnly = () => {
    assert.equal(get("detail-scope").value, "task");
    assert.equal(get("scope-task-option").disabled, false);
    assert.match(get("scope-task-option").textContent, /HUB-028/);
    assert.match(get("agent-map").innerHTML, /class="agent-empty"/);
    assert.doesNotMatch(get("agent-map").innerHTML, /data-task-id=|class="agent-entry"/);
    assert.equal(get("path-task").value, taskId);
    assert.equal(params().get("scope"), "task");
  };
  assert.equal(get("scope-control").hidden, false);
  taskOnly();

  setScope("project");
  assert.equal(get("detail-scope").value, "project");
  assert.equal(params().has("scope"), false);
  assert.equal(params().get("task"), taskId);
  assert.match(get("agent-map").innerHTML, /data-task-id="HUB-024"/);
  assert.equal(get("path-task").value, taskId);

  setScope("task");
  taskOnly();
  win.history.back();
  assert.equal(get("detail-scope").value, "project");
  assert.equal(params().has("scope"), false);
  assert.equal(params().get("task"), taskId);
  win.history.forward();
  taskOnly();
  stop();
});

test("primary and secondary navigation use canonical routes and browser history", () => {
  const {get, win, stop} = openView();
  const primary = get("nav").children;
  const secondary = get("secondary-nav").children;
  const currentPage = () => [...primary, ...secondary]
    .find(link => link.getAttribute("aria-current") === "page")?.dataset.page;
  const select = page => [...primary, ...secondary].find(link => link.dataset.page === page).fire("click");

  select("progress");
  assert.equal(currentPage(), "progress");
  let query = new URLSearchParams(win.location.search);
  assert.equal(query.get("view"), "progress");
  assert.equal(query.has("mode"), false);

  select("relations");
  assert.equal(currentPage(), "relations");
  query = new URLSearchParams(win.location.search);
  assert.equal(query.get("view"), "relations");
  assert.equal(get("relations").hidden, false);

  select("history");
  assert.equal(currentPage(), "history");
  win.history.back();
  assert.equal(currentPage(), "relations");
  win.history.back();
  assert.equal(currentPage(), "progress");
  win.history.forward();
  assert.equal(currentPage(), "relations");
  stop();
});

test("focused route includes explicit evidence in order and excludes unrelated work", () => {
  const path = pathHTML(task("HUB-024"), frame, catalog);
  assert.ok(path.indexOf("HUB-021") < path.indexOf("HUB-024"));
  assert.ok(path.indexOf("HUB-024") < path.lastIndexOf("HUB-025"));
  assert.match(path, /充足/);
  assert.match(path, /出典|根拠/);
  assert.doesNotMatch(path, /VIEW-012|HUB-026/);
  const waiting = pathHTML(task("HUB-025"), frame, catalog);
  assert.match(waiting, /HUB-024/);
  assert.match(waiting, /完了待ち|未完了/);
});

test("unmapped edge does not assert a blocker, and no-coverage is distinct from no recorded edges", () => {
  const unknown = pathHTML(task("HUB-028"), frame, catalog);
  assert.match(unknown, /参照先不明/);
  assert.match(unknown, /未確認/);
  assert.match(unknown, /充足不明|関係未確認/);
  assert.doesNotMatch(unknown, /完了待ち|先行タスクなし/);
  assert.match(pathHTML(task("VIEW-012"), frame, catalog), /登録された先行タスクなし|先行タスクは登録されていません/);
});

test("project controls filter both work and history and preserve task selection across views", () => {
  const {get, stop} = openView();
  const project = get("project");
  const nav = get("nav").children;
  const secondary = get("secondary-nav").children;
  const select = value => { project.value = value; project.fire("change"); };
  select("viewer");
  assert.deepEqual(new Set(get("task-list").children.map(el => el.dataset.task)),
    new Set(tasks.filter(task => task.projectId === "viewer").map(task => task.id)));
  secondary.find(button => button.dataset.page === "history").fire("click");
  assert.doesNotMatch(get("review-list").innerHTML, /HUB-0/);
  select("*");
  assert.match(get("review-list").innerHTML, /HUB-021/);
  nav.find(button => button.dataset.page === "progress").fire("click");
  get("path-task").value = "HUB-025";
  get("path-task").fire("change");
  nav.find(button => button.dataset.page === "overview").fire("click");
  assert.equal(get("task-list").children.find(el => el.dataset.task === "HUB-025").attributes.get("aria-pressed"), "true");
  assert.match(get("preview").innerHTML, /完了待ち|未完了/);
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
  assert.match(row, /class="status unknown"/);
  assert.doesNotMatch(row, /CI 成功/);
  const history = historyHTML([literal], frame, new Map());
  assert.equal(history.count, 1);
  assert.match(history.html, /CI 成功/);
  assert.match(rowHTML(task("HUB-027"), frame, "repo", ""), /前回|更新途絶/);
  assert.match(pathHTML(task("HUB-025"), frame, catalog), /予定|計画/);
  assert.match(pathHTML(task("HUB-025"), frame, catalog), /08:59:30/);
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
  assert.match(simRow.innerHTML, /data-ci="running"/);
  assert.match(simRow.innerHTML, /実行中/);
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
  const detail = pathHTML(selected, frame, {...catalog, byId:new Map(catalog.byId).set(selected.id, selected)});
  assert.ok(detail.includes(longTitle));
});

test("the map opens the exact repository task and follows both sides of the Hub join", () => {
  const {get, stop} = openView(true);
  const follow = (panel, id) => {
    assert.ok(panel.innerHTML.includes('data-focus-task="' + id + '"'), "missing route " + id);
    const event = new Event("click");
    Object.defineProperty(event, "target", {value:{closest:() => ({dataset:{focusTask:id}})}});
    panel.dispatchEvent(event);
    assert.equal(get("relations").hidden, false);
    assert.equal(get("path-task").value, id);
  };
  const mapTab = get("nav").children.find(button => button.dataset.page === "agents");
  mapTab.fire("click");
  for (const name of ["Codex", "Claude", "Gemini"]) assert.match(get("agent-map").innerHTML, new RegExp(name));
  follow(get("agent-map"), "HUB-024");
  follow(get("full-path"), "HUB-021");
  follow(get("full-path"), "HUB-026");
  follow(get("full-path"), "HUB-025");
  assert.match(get("full-path").innerHTML, /HUB-024/);
  const picker = get("project");
  picker.value = "viewer"; picker.fire("change");
  mapTab.fire("click");
  assert.doesNotMatch(get("agent-map").innerHTML, /HUB-024/);
  follow(get("agent-map"), "task:viewer:device:pr:122");
  assert.match(get("full-path").innerHTML, /別環境の実行を確認/);
  stop();
});

test("refresh reopens and refocuses the same disclosure after a run changes position", () => {
  const doc = {};
  const controls = keys => keys.map(key => ({
    open:false, dataset:{detailKey:key, focusKey:key + "-summary"},
    focus() { doc.activeElement = this; },
  }));
  let items = controls(["first", "second"]);
  items[1].open = true;
  items[1].focus();
  const panel = {
    ownerDocument:doc, scrollTop:82,
    contains:node => items.includes(node),
    querySelectorAll:sel => sel === "details[open]" ? items.filter(item => item.open) : items,
    set innerHTML(value) { items = controls(value.split(" ")); doc.activeElement = null; this.scrollTop = 0; },
    focus() { doc.activeElement = this; },
  };
  updatePanel(panel, "second first third");
  assert.equal(items[0].open, true);
  assert.equal(items[1].open, false);
  assert.equal(doc.activeElement, items[0]);
  assert.equal(panel.scrollTop, 82);
  updatePanel(panel, "first third");
  assert.equal(doc.activeElement, panel);
});

test("raw IDs are visible only in initially collapsed disclosures, and CI and PR use their own timestamps", () => {
  const selected = task("HUB-024");
  const html = pathHTML(selected, frame, catalog);
  const map = agentMapHTML([selected], frame, catalog);
  const row = rowHTML(selected, frame, "project-overview", "");
  const text = markup => markup.replace(/<[^>]*>/g, " ");
  const closedText = markup => text(markup.replace(/<details\b[^>]*>[\s\S]*?<\/details>/g, ""));
  for (const run of readTask(frame, selected).activity.runs) {
    for (const id of [run.runKey, run.sessionId]) {
      for (const panel of [html, map]) {
        assert.ok(text(panel).includes(id), "missing technical identifier");
        assert.ok(!closedText(panel).includes(id), "identifier outside a disclosure");
        assert.doesNotMatch(panel, /<details\b[^>]*\sopen[\s=>]/);
      }
      assert.ok(!row.includes(id));
      assert.ok(!rowLabel(selected, frame, catalog).includes(id));
    }
  }
  assert.match(html, /overview-tests/);
  assert.match(html, /08:59:30/);
  assert.match(html, /08:58:45/);
  assert.match(html, /demo\/hub-progress-panel/);
  assert.match(html, /親/);
});
