import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {mount} from "./app.mjs";
import {tasks, edges, projects, repositories, demoFrame} from "./demo.mjs";
import {rowHTML, rowLabel, pathHTML, historyHTML, agentMapHTML} from "./views.mjs";
import {readTask} from "./application/progress.mjs";
import {agentProviderLabel} from "./ui/views.mjs";
import {pageNames} from "./application/map-route.mjs";
import {mapLocation, reviewEntry, reviewLocation, reviewRoute} from "./application/review-route.mjs";
import {showReviewContext} from "./ui/review-context.mjs";
import {openReviewPage} from "./review.mjs";
import {createHost, findAction, findAnyAction, findAncestorTag, findField} from "./simulation/ui/fake-dom.mjs";
import {updatePanel} from "./ui/panel.mjs";

const shell = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const frame = demoFrame(0);

test("local provider has a Japanese display label", () => {
  assert.equal(agentProviderLabel("local"), "ローカル");
});
const task = id => tasks.find(t => t.id === id);
const catalog = {edges, byId:new Map(tasks.map(t => [t.id, t])), repos:new Map(repositories.map(repo => [repo.id, repo])),
  projectsById:new Map(projects.map(project => [project.id, project]))};

// A narrow adapter for the DOM calls made by mount. No layout or browser engine.
class Element extends EventTarget {
  constructor(doc) {
    super();
    this.doc = doc;
    this.ownerDocument = doc;
    this.id = "";
    this.tagName = "";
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
  closest(selector) {
    if (selector === "[data-focus-task]" && this.dataset.focusTask) return this;
    return this.parentNode?.closest(selector) ?? null;
  }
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

function openView(mobile = false, target = "", {state = null, localStorage = new Map(), sessionStorage = new Map(), readHistory,
  fetch = async () => ({ok:false})} = {}) {
  const doc = new EventTarget();
  const elements = new Map(Array.from(shell.matchAll(/ id="([^"]+)"/g), ([,id]) => {
    const element = new Element(doc);
    element.id = id;
    element.attributes.set("id", id);
    return [id, element];
  }));
  const get = id => elements.get(id);
  doc.createElement = tag => {
    const element = new Element(doc);
    element.tagName = String(tag).toUpperCase();
    return element;
  };
  doc.createElementNS = (_namespace, tag) => doc.createElement(tag);
  doc.getElementById = get;
  const attach = (parent, ...children) => {
    if (get(parent)) get(parent).append(...children.filter(id => get(id)).map(get));
  };
  attach("main", "task-breadcrumb");
  attach("settings-drawer", "settings-close", "settings-management", "settings-management-unavailable");
  attach("project-filter", "filter-close", "filter-all", "filter-projects", "filter-apply");
  get("settings-toggle").hidden = true;
  get("settings-management").hidden = true;
  get("settings-management").href = "/management";
  get("settings-management-unavailable").hidden = false;
  for (const [id, close] of [["settings-drawer", "settings-close"], ["project-filter", "filter-close"]]) {
    const drawer = get(id);
    let beforeDialog;
    drawer.showModal = () => {
      beforeDialog = doc.activeElement;
      drawer.open = true;
      get(close).focus();
    };
    drawer.close = () => {
      drawer.open = false;
      beforeDialog?.focus();
    };
  }
  attach("task-breadcrumb", "task-overview", "task-code");
  attach("progress", "branch-view", "list-view");
  attach("branch-view", "open-task", "branch-plot", "branch-selection", "branch-detail");
  attach("branch-view", "project-changes");
  attach("list-view", "summary", "task-list");
  attach("task-detail", "task-context", "task-back", "task-review", "full-path");
  attach("task-detail", "task-events");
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
    fetch,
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
  const stop = mount(doc, win, {readHistory});
  return {doc, get, stop, win, entries, scrollCalls, localStorage, sessionStorage, at(s) { now = s * 1000; interval?.(); }};
}

function descendants(element) {
  return element.children.flatMap(child => [child, ...descendants(child)]);
}

function elementText(element) {
  return [element.textContent ?? element.innerHTML ?? "", ...element.children.map(elementText)].join(" ");
}

function historyRows(element) {
  return descendants(element).filter(child => child.tagName === "LI");
}

function historyArticleMarkup(markup, taskId) {
  const article = markup.split("</article>").find(row => row.includes('class="history-row"') &&
    row.includes(`data-task-id="${taskId}"`));
  return article ? article + "</article>" : "";
}

function historyCurrentMarkup(article) {
  return article.match(/<section class="history-current[^"]*">[\s\S]*?<\/section>/)?.[0] ?? "";
}

function historyObservationsMarkup(article) {
  return article.match(/<details class="history-observations[^"]*"[\s\S]*?<\/details>/)?.[0] ?? "";
}

function simpleMarkupText(markup) {
  return markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function primaryCIStatus(markup) {
  return markup.match(/<[^>]+\bdata-ci="([^"]+)"/i)?.[1] ?? null;
}

function eventCursor(event, taskId = null) {
  return {projectId:event.projectId, taskId, at:event.at, seq:event.seq};
}

function historyEvents(projectId, taskId, newestSeq, count, newestAt, title = "確認") {
  const eventTaskId = taskId ?? "HUB-024";
  const repositoryId = taskId?.startsWith("task:viewer:sim:") ? "repo:viewer:sim" : "repo-hub";
  const prNumber = taskId?.startsWith("task:viewer:sim:") ? 122 : 24;
  return Array.from({length:count}, (_, index) => ({
    projectId,
    at:newestAt - index * 1000,
    seq:newestSeq - index,
    kind:index === 0 ? "approval" : "change",
    title:index === 0 ? title : `${title} ${index}`,
    taskIds:[eventTaskId],
    ...(index === 0 ? {target:{taskId:eventTaskId, repositoryId, prNumber,
      head:"feature/history", base:"main", revision:731234}} : {}),
  }));
}

function flushPromises() {
  return new Promise(resolve => setImmediate(resolve));
}

async function settleUntil(condition) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (condition()) return;
    await flushPromises();
  }
  throw new Error("Timed out waiting for history state");
}

test("a related task in the map panel selects its graph node without opening detail or moving the document", () => {
  const {get, win, doc, at, stop} = openView(true, "?view=overview&mode=branch&task=HUB-024");
  try {
    const panel = get("branch-detail");
    assert.match(panel.innerHTML, /overview-tests/);
    win.scrollTo(0, 210);
    for (const id of ["HUB-021", "HUB-026"]) {
      assert.ok(panel.innerHTML.includes('data-focus-task="' + id + '"'));
      const click = new Event("click");
      Object.defineProperty(click, "target", {value:{closest:() => ({dataset:{focusTask:id}})}});
      panel.dispatchEvent(click);
      assert.equal(new URLSearchParams(win.location.search).get("mode"), "branch");
      assert.equal(doc.activeElement.dataset.branchTask, id);
      assert.equal(get("task-detail").hidden, true);
      assert.equal(win.scrollY, 210);
    }
    const focused = doc.activeElement;
    at(30);
    assert.equal(doc.activeElement, focused);
    assert.doesNotMatch(panel.innerHTML, /overview-tests|<time\b/);
    assert.match(get("open-task").href, /task=HUB-026/);
  } finally {
    stop();
  }
});

function reviewBackHref(reviewHref) {
  const controls = new Map(["back-to-map", "review-context", "sample-link"]
    .map(id => [id, {hidden:true}]));
  const doc = {getElementById:id => controls.get(id)};
  showReviewContext(doc, new URL(reviewHref, "http://localhost/").search);
  return controls.get("back-to-map").href;
}

test("the graph heading links directly to detail and old selection bookmarks still focus the summary", () => {
  const overview = shell.match(/<section id="branch-view"[^>]*>([\s\S]*?)<\/section>/)[1];
  assert.equal((overview.match(/<a\b/g) ?? []).length, 1);
  assert.match(overview, /<div class="branch-heading">\s*<h2[^>]*>[^<]+<\/h2>\s*<a id="open-task"[^>]*>タスク詳細<\/a>/);
  assert.doesNotMatch(overview, /branch-guide|href="#branch-selection"/);
  assert.match(overview, /id="branch-plot"[^>]*aria-labelledby="branch-heading"[^>]*tabindex="0"/);

  const map = openView(true, "?project=hub&view=overview&task=HUB-024&mode=branch#branch-selection");
  try {
    assert.equal(map.doc.activeElement, map.get("branch-selection"));
    const link = map.get("open-task");
    assert.equal(link.href, mapLocation("HUB-024", "hub", "overview", "task"));
    const sourceURL = map.win.location.href;
    link.fire("click");
    assert.equal(map.win.history.length, 2);
    assert.equal(map.get("task-detail").hidden, false);
    assert.equal(map.doc.activeElement, map.get("page-name"));
    map.win.history.back();
    assert.equal(map.win.location.href, sourceURL);
    assert.equal(map.doc.activeElement, link);
  } finally {
    map.stop();
  }
});

test("switching to an empty project clears the detail link until a task is selected again", t => {
  projects.push({id:"empty", name:"空のプロジェクト"});
  t.after(() => projects.pop());
  const map = openView(false, "?project=hub&task=HUB-024");
  t.after(map.stop);
  const link = map.get("open-task");
  assert.equal(link.hidden, false);
  assert.equal(link.href, mapLocation("HUB-024", "hub", "overview", "task"));
  const picker = map.get("project");
  picker.value = "empty";
  picker.fire("change");
  assert.equal(link.hidden, true);
  assert.equal(link.getAttribute("href"), null);
  const entryCount = map.win.history.length;
  link.fire("click");
  assert.equal(map.win.history.length, entryCount);
  assert.equal(map.get("branch-view").hidden, false);
  picker.value = "hub";
  picker.fire("change");
  assert.equal(link.hidden, false);
  assert.equal(link.href, mapLocation("HUB-024", "hub", "overview", "task"));
});

test("graph cards keep CI, concurrent work and selection independently readable", () => {
  const {get, stop} = openView(true, "?project=hub&view=overview&mode=branch&task=HUB-024");
  try {
    const nodes = get("branch-plot").querySelectorAll("*");
    const card = id => nodes.find(node => node.dataset.branchTask === id);
    const combined = card("HUB-024");
    assert.equal(combined.getAttribute("aria-pressed"), "true");
    assert.equal(combined.dataset.cardState, "ci");
    assert.match(combined.getAttribute("aria-label"), /作業中。CI検証中/);
    const labels = combined.querySelectorAll("*").map(node => node.textContent);
    assert.ok(labels.includes("CI検証中") && labels.includes("担当は作業中"));
    assert.equal(card("HUB-028").dataset.cardState, "ci");
    assert.doesNotMatch(card("HUB-028").getAttribute("aria-label"), /作業中/);
    assert.equal(card("HUB-026").dataset.cardState, "working");
    assert.equal(card("HUB-025").dataset.cardState, "neutral"); // queued CI
  } finally {
    stop();
  }
});

test("graph selection stays in place and opens the selected task in its overview detail", () => {
  const {get, doc, at, stop, win} = openView(true);
  const descendants = element => element.children.flatMap(child => [child, ...descendants(child)]);
  const find = id => descendants(get("branch-plot")).find(node => node.dataset.branchTask === id);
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
  assert.match(get("branch-selection").textContent, /HUB-026/);
  zoomButton(get, "in").fire("click");
  assert.equal(zoomButton(get, "reset").textContent, "125%");
  at(85);
  assert.equal(zoomButton(get, "reset").textContent, "125%");
  const open = get("open-task");
  const taskRoute = new URL(open.href, "http://localhost/").searchParams;
  assert.equal(taskRoute.get("project"), "hub");
  assert.equal(taskRoute.get("view"), "overview");
  assert.equal(taskRoute.get("mode"), "task");
  assert.equal(taskRoute.get("task"), "HUB-026");
  open.focus();
  open.fire("click");
  assert.equal(get("task-detail").hidden, false);
  assert.match(get("page-name").textContent, /HUB-026/);
  assert.match(get("page-name").textContent, new RegExp(task("HUB-026").title));
  assert.match(get("full-path").innerHTML, /HUB-021/);
  assert.match(new URL(get("task-back").href, "http://localhost/").search, /view=overview/);
  assert.equal(new URL(get("task-back").href, "http://localhost/").searchParams.get("mode"), "branch");
  get("task-overview").fire("click");
  assert.equal(get("task-detail").hidden, true);
  assert.equal(get("branch-view").hidden, false);
  assert.equal(new URLSearchParams(win.location.search).get("task"), "HUB-026");
  assert.equal(zoomButton(get, "reset").textContent, "125%");
  get("project").value = "viewer";
  get("project").fire("change");
  assert.equal(zoomButton(get, "reset").textContent, "100%");
  const paths = descendants(get("branch-plot")).filter(path => path.dataset.to);
  assert.deepEqual(paths.map(path => [path.dataset.from, path.dataset.to]).sort(), edges
    .filter(edge => edge.to.startsWith("task:viewer:")).map(edge => [edge.from ?? "", edge.to]).sort());
  stop();
});

test("desktop and mobile task rows open detail and restore their source list position", () => {
  for (const mobile of [false, true]) {
    const map = openView(mobile, "?project=viewer&view=progress");
    const id = "task:viewer:device:pr:122";
    const row = map.get("task-list").children.find(anchor => anchor.dataset.task === id);
    assert.equal(row.tagName, "A");
    const destination = new URL(row.href, "http://localhost/");
    assert.equal(destination.searchParams.get("project"), "viewer");
    assert.equal(destination.searchParams.get("view"), "overview");
    assert.equal(destination.searchParams.get("mode"), "task");
    assert.equal(destination.searchParams.get("task"), id);
    map.win.scrollTo(0, 240);
    row.focus();
    row.fire("click");
    assert.equal(map.get("task-detail").hidden, false);
    assert.equal(map.get("list-view").hidden, true);
    assert.match(map.get("page-name").textContent, /#122/);
    assert.match(map.get("page-name").textContent, new RegExp(task(id).title));
  assert.match(map.get("task-context").innerHTML, /Device/);
    assert.match(map.get("full-path").innerHTML, /task:viewer:device:pr:122/);
    const source = new URL(map.get("task-back").href, "http://localhost/");
    assert.equal(source.searchParams.get("project"), "viewer");
    assert.equal(source.searchParams.get("view"), "progress");
    assert.equal(source.searchParams.has("scope"), false);

    map.win.history.back();
    assert.equal(map.get("list-view").hidden, false);
    assert.equal(map.doc.activeElement, row);
    assert.equal(map.win.scrollY, 240);
    map.win.history.forward();
    assert.equal(map.get("task-detail").hidden, false);
    assert.equal(new URLSearchParams(map.win.location.search).get("mode"), "task");
    map.stop();
  }
});

test("mock review round trips duplicate PR #122 tasks to their source graph and restores its zoom", () => {
  for (const [taskId, repositoryId, repositoryName] of [
    ["task:viewer:sim:pr:122", "repo:viewer:sim", "Sim"],
    ["task:viewer:device:pr:122", "repo:viewer:device", "Device"],
  ]) {
    const map = openView(true,
      `?project=viewer&view=overview&mode=branch&task=${encodeURIComponent(taskId)}`);
    const descendants = element => element.children.flatMap(child => [child, ...descendants(child)]);
    const zoomButton = (view, action) => descendants(view("branch-view")).find(button => button.dataset.zoom === action);
    zoomButton(map.get, "in").fire("click");
    assert.equal(zoomButton(map.get, "reset").textContent, "125%");
    map.get("open-task").focus();
    map.get("open-task").fire("click");
    assert.equal(map.get("task-detail").hidden, false);
    map.win.history.back();
    assert.equal(map.get("branch-view").hidden, false);
    assert.equal(zoomButton(map.get, "reset").textContent, "125%");
    map.get("branch-plot").scrollLeft = 48;
    map.get("branch-plot").scrollTop = 32;
    zoomButton(map.get, "in").fire("click");
    assert.equal(zoomButton(map.get, "reset").textContent, "156%");
    const latestSourcePosition = {
      left:map.get("branch-plot").scrollLeft,
      top:map.get("branch-plot").scrollTop,
    };
    map.win.history.forward();
    assert.equal(map.get("task-detail").hidden, false);
    const link = map.get("task-review");
    assert.equal(link.hidden, false);
    const destination = new URL(link.href, "http://localhost/");
    assert.equal(destination.searchParams.get("repo"), repositoryId);
    assert.equal(destination.searchParams.get("pr"), "122");
    assert.equal(destination.searchParams.get("task"), taskId);
    assert.match(link.textContent, new RegExp(repositoryName));

    link.fire("click");
    const backHref = reviewBackHref(link.href);
    const back = new URL(backHref, "http://localhost/");
    assert.equal(back.searchParams.get("project"), "viewer");
    assert.equal(back.searchParams.get("view"), "overview");
    assert.equal(back.searchParams.get("mode"), "task");
    assert.equal(back.searchParams.get("task"), taskId);
    assert.equal(back.hash, "#task-review");
    const returned = openView(true, backHref, {sessionStorage:map.sessionStorage});
    assert.equal(returned.get("task-detail").hidden, false);
    assert.equal(new URLSearchParams(returned.win.location.search).get("task"), taskId);
    assert.equal(returned.doc.activeElement, returned.get("task-review"));
    assert.equal(returned.get("task-back").hidden, false);
    const source = new URL(returned.get("task-back").href, "http://localhost/");
    assert.equal(source.searchParams.get("view"), "overview");
    assert.equal(source.searchParams.get("mode"), "branch");
    assert.equal(source.searchParams.get("task"), taskId);
    returned.get("task-back").fire("click");
    assert.equal(returned.get("task-detail").hidden, true);
    assert.equal(returned.get("branch-view").hidden, false);
    assert.equal(zoomButton(returned.get, "reset").textContent, "156%");
    assert.equal(returned.get("branch-plot").scrollLeft, latestSourcePosition.left);
    assert.equal(returned.get("branch-plot").scrollTop, latestSourcePosition.top);
    returned.stop();
    map.stop();
  }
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
  assert.equal(controls.get("back-to-map").href, fallback.back + "#task-review");
  query.set("repo", "repo:viewer:sim");
  assert.equal(resolve(query).target, null);
  assert.equal(resolve(query).route, null);
});

test("branch review and independent example preserve the chosen map without changing PR identity", () => {
  for (const id of ["task:viewer:sim:pr:122", "task:viewer:device:pr:122", "VIEW-012"]) {
    const selected = task(id);
    const record = item => readTask(frame, item).review;
    const route = reviewRoute(selected, record(selected));
    const query = new URL(reviewLocation(route, id, "*"), "http://localhost").searchParams;
    const entry = reviewEntry(query, tasks, record);
    assert.equal(entry.source.id, id);
    assert.equal(entry.route.repositoryId, selected.repositoryId);
    assert.equal(entry.back, mapLocation(id, "*", "overview", "task"));
    assert.equal(new URL(entry.back, "http://localhost").searchParams.get("view"), "overview");
    assert.equal(new URL(entry.back, "http://localhost").searchParams.get("mode"), "task");
    if (!route.fixture) {
      assert.equal(entry.target, null);
      const sample = reviewEntry(new URL(entry.sampleHref, "http://localhost").searchParams, tasks, record);
      assert.equal(sample.back, entry.back);
      assert.equal(sample.example, true);
    }
  }
});

test("the selected map PR completes a revision through the mounted review page and returns to the map", () => {
  const map = openView(true, "?project=viewer&view=progress");
  const taskId = "task:viewer:sim:pr:122";
  map.get("task-list").children.find(row => row.dataset.task === taskId).fire("click");
  const href = map.get("task-review").attributes.get("href");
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
  assert.equal(findField(host, "feedback"), null);
  click("return");
  const feedback = findField(host, "feedback");
  feedback.value = "結果表に所要時間の単位を追記してください。";
  feedback.dispatchEvent(new Event("input"));
  click("submit-return");
  assert.match(host.textContent, /送信直後 · 未達/);
  assert.ok(findAction(host, "revise"));
  click("ack");
  assert.match(host.textContent, /模擬受領済み/);
  click("revise");
  assert.ok(findAction(host, "approve").disabled);
  click("refresh");
  click("review");
  open("ci-pass");
  click("ci-pass");
  click("approve");
  assert.doesNotMatch(host.textContent, /レビュー演習が完了しました/);
  open("merge");
  assert.equal(findAction(host, "permit"), null);
  assert.ok(findAction(host, "merge").disabled);
  completeOutputs();
  assert.equal(findAction(host, "merge").disabled, false);
  click("merge");
  assert.match(host.textContent, /レビュー演習が完了しました/);
  click("back");
  assert.match(host.textContent, /履歴を再生中/);
  click("latest");
  click("reset");
  assert.ok(findAction(host, "return"));
  assert.match(host.textContent, /xpotato-demo\/Sim #122/);
  assert.match(host.textContent, /Codex作業の引継ぎ/);
  assert.match(host.textContent, /このタスクの経緯 · 0 件/);
  assert.doesNotMatch(host.textContent, /所要時間　12 秒/);
  lab.unmount();
  const returnUrl = controls.get("back-to-map").href;
  const returned = openView(true, returnUrl, {sessionStorage:map.sessionStorage});
  assert.equal(new URLSearchParams(returned.win.location.search).get("task"), taskId);
  assert.equal(returned.get("task-detail").hidden, false);
  assert.equal(returned.doc.activeElement, returned.get("task-review"));
  returned.stop();
  map.stop();
});

test("document opens on the overview and exposes distinct primary and secondary navigation", () => {
  assert.match(shell, /<html lang="ja">/);
  assert.match(shell, /class="demo-label">合成デモ/);
  assert.doesNotMatch(shell, /<(?:script|link)[^>]+(?:src|href)="https?:/);
  assert.match(shell, /<\/header>\s*<nav class="hub-nav" aria-label="メイン">/);
  assert.equal((shell.match(/aria-label="メイン"/g) ?? []).length, 1);
  const {get, stop} = openView();
  const primary = get("nav").children;
  const secondary = get("secondary-nav").children;
  assert.deepEqual(primary.map(link => link.dataset.page), ["overview", "progress", "agents"]);
  assert.deepEqual(secondary.map(link => link.dataset.page), ["history"]);
  assert.equal(secondary[0].innerHTML, pageNames.history, "the legacy PR・CI route keeps its explicit label");
  assert.equal(primary.find(link => link.dataset.page === "overview").getAttribute("aria-current"), "page");
  assert.ok(secondary.every(link => link.getAttribute("aria-current") === null));
  assert.doesNotMatch(shell, /id="mode-(?:list|branch)"/);
  assert.doesNotMatch(shell, /id="scope-control"|id="detail-scope"/);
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

test("Back from persistent navigation restores the open history, document position and invoking link", async () => {
  const view = openView(true, "?project=hub");
  try {
    const link = view.get("nav").children.find(item => item.dataset.page === "progress");
    const rows = () => historyRows(view.get("project-changes-rows")).map(row => row.dataset.eventSeq);
    view.get("project-changes-toggle").fire("click");
    await settleUntil(() => rows().length === 20);
    const before = rows();
    assert.equal(before.length, 20);
    view.win.scrollTo(0, 1500);
    link.focus();
    link.fire("click");
    assert.equal(link.getAttribute("aria-current"), "page");
    view.win.history.back();
    assert.equal(view.win.scrollY, 1500);
    assert.equal(view.doc.activeElement, link);
    assert.equal(view.get("project-changes-body").hidden, false);
    assert.deepEqual(rows(), before);
  } finally {
    view.stop();
  }
});

test("the settings drawer reveals management only after a successful HEAD", async () => {
  assert.match(shell, /<header class="hub-header mast">[\s\S]*?<button id="settings-toggle"[^>]+aria-label="設定メニュー"[^>]+hidden>/);
  assert.match(shell, /<dialog id="settings-drawer"[^>]+aria-labelledby="settings-title">/);
  assert.doesNotMatch(shell, /desk-link|タスクデスクへ/);
  for (const status of [200, 404, null]) {
    const requests = [];
    const {doc, get, win, stop} = openView(true, "/project/", {fetch:async (path, options) => {
      requests.push([path, options.method, options.redirect]);
      if (status === null) throw new Error("offline");
      return {ok:status === 200};
    }});
    try {
      const drawer = get("settings-drawer");
      const toggle = get("settings-toggle");
      assert.equal(toggle.hidden, false);
      assert.equal(get("settings-management").hidden, true);
      await Promise.resolve();
      assert.deepEqual(requests, [["/management", "HEAD", "error"]]);
      assert.equal(get("settings-management").hidden, status !== 200);
      assert.equal(get("settings-management-unavailable").hidden, status === 200);

      toggle.fire("click");
      assert.equal(drawer.open, true);
      assert.equal(doc.activeElement, get("settings-close"));
      get("settings-close").fire("click");
      assert.equal(drawer.open, false);
      assert.equal(doc.activeElement, toggle);
      assert.equal(win.history.length, 1);
    } finally { stop(); }
  }
});

test("mounted project menu changes pages and restores the graph and its invoking control on Back", () => {
  const {doc, get, win, stop} = openView(true, "/project/?project=hub&view=overview&mode=branch&task=HUB-025");
  try {
    const menu = get("nav-page");
    const go = get("nav-go");
    assert.deepEqual(menu.children.map(option => [option.value, option.textContent]), Object.entries(pageNames));
    assert.equal(menu.value, "overview");

    menu.value = "progress";
    assert.equal(get("branch-view").hidden, false);
    go.fire("click");
    assert.equal(get("list-view").hidden, false);
    assert.equal(win.location.pathname, "/project/index.html");
    get("settings-toggle").fire("click");
    assert.equal(get("settings-drawer").open, true);
    win.history.back();
    assert.equal(get("settings-drawer").open, false);
    assert.equal(get("branch-view").hidden, false);
    assert.equal(new URLSearchParams(win.location.search).get("task"), "HUB-025");
    assert.equal(menu.value, "overview");
    assert.equal(doc.activeElement, go);
  } finally {
    stop();
  }
});

test("bare and legacy routes resolve to graph, project pages, or overview-owned detail", () => {
  const bare = openView();
  assert.equal(bare.get("branch-view").hidden, false);
  assert.equal(bare.get("task-detail")?.hidden ?? true, true);
  bare.stop();

  const stored = new Map([["view", "progress"], ["mode", "list"]]);
  const plain = openView(false, "", {state:{view:"progress", mode:"list"}, localStorage:stored, sessionStorage:stored});
  assert.equal(plain.get("branch-view").hidden, false);
  assert.equal(plain.get("list-view").hidden, true);
  plain.stop();

  const projectList = openView(false, "?project=viewer&view=progress");
  assert.equal(projectList.get("list-view").hidden, false);
  assert.equal(projectList.get("task-list").children.length,
    tasks.filter(item => item.projectId === "viewer").length);
  assert.equal(projectList.get("scope-control")?.hidden ?? true, true);
  assert.equal(new URLSearchParams(projectList.win.location.search).has("scope"), false);
  projectList.stop();

  const agents = openView(false, "?project=viewer&view=agents");
  assert.equal(agents.get("agents").hidden, false);
  assert.ok(agents.get("agent-map").innerHTML.includes("task:viewer:"));
  assert.equal(new URLSearchParams(agents.win.location.search).has("scope"), false);
  agents.stop();

  const legacyScoped = openView(false, "?project=viewer&view=agents&scope=task");
  assert.equal(legacyScoped.get("task-detail").hidden, false);
  assert.equal(new URLSearchParams(legacyScoped.win.location.search).get("mode"), "task");
  const legacyTask = task(new URLSearchParams(legacyScoped.win.location.search).get("task"));
  assert.ok(legacyTask);
  assert.ok(legacyScoped.get("page-name").textContent.includes(legacyTask.code));
  assert.equal(new URLSearchParams(legacyScoped.win.location.search).has("scope"), false);
  legacyScoped.stop();

  const bareRelations = openView(false, "?view=relations");
  assert.equal(bareRelations.get("task-detail").hidden, false);
  assert.equal(new URLSearchParams(bareRelations.win.location.search).get("mode"), "task");
  bareRelations.stop();

  const missingTask = openView(false, "?project=viewer&view=overview&mode=task");
  assert.equal(missingTask.get("task-detail").hidden, true);
  assert.equal(missingTask.get("branch-view").hidden, false);
  missingTask.stop();
});

test("direct overview links distinguish graph selection from task detail", () => {
  const graph = openView(false, "?project=hub&view=overview&mode=branch&task=HUB-024");
  assert.equal(graph.get("branch-view").hidden, false);
  assert.equal(graph.get("task-detail").hidden, true);
  assert.equal(graph.doc.activeElement.dataset.branchTask, "HUB-024");
  assert.deepEqual(graph.scrollCalls, []);
  graph.get("nav").children.find(link => link.dataset.page === "progress").fire("click");
  graph.get("nav").children.find(link => link.dataset.page === "overview").fire("click");
  assert.equal(graph.doc.activeElement.dataset.branchTask, "HUB-024");
  graph.stop();

  const detail = openView(false, "?project=hub&view=overview&mode=task&task=HUB-024");
  assert.equal(detail.get("task-detail").hidden, false);
  assert.equal(detail.get("branch-view").hidden, true);
  assert.match(detail.get("page-name").textContent, /HUB-024/);
  assert.match(detail.get("page-name").textContent, new RegExp(task("HUB-024").title));
  assert.ok(detail.get("task-overview").href.includes("mode=branch"));
  detail.stop();
});

test("project navigation stays project-wide and browser history restores each page", () => {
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
  assert.equal(query.has("scope"), false);
  assert.equal(get("task-list").children.length, tasks.filter(item => item.projectId === "hub").length);

  select("agents");
  assert.equal(currentPage(), "agents");
  query = new URLSearchParams(win.location.search);
  assert.equal(query.get("view"), "agents");
  assert.equal(query.has("scope"), false);

  select("history");
  assert.equal(currentPage(), "history");
  win.history.back();
  assert.equal(currentPage(), "agents");
  win.history.back();
  assert.equal(currentPage(), "progress");
  win.history.forward();
  assert.equal(currentPage(), "agents");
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
  const {get, stop, win} = openView();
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
  const sourceTask = new URLSearchParams(win.location.search).get("task");
  get("task-list").children.find(el => el.dataset.task === "HUB-025").fire("click");
  assert.equal(get("task-detail").hidden, false);
  const source = new URL(get("task-back").href, "http://localhost/");
  assert.equal(source.searchParams.get("project"), "*");
  assert.equal(source.searchParams.get("view"), "progress");
  assert.equal(source.searchParams.get("task"), sourceTask);
  stop();
});

test("the PR and CI route scopes duplicate PR numbers and separates current from legacy evidence", () => {
  const view = openView(false, "?project=viewer&view=history");
  try {
    assert.equal(view.get("history").hidden, false);
    assert.equal(new URLSearchParams(view.win.location.search).get("view"), "history");
    const markup = view.get("review-list").innerHTML;
    const rows = markup.match(/<article class="history-row"/g) ?? [];
    assert.equal(rows.length, 4, "viewer history must contain only its four current/recorded task rows");
    const row = id => historyArticleMarkup(markup, id);
    const current = id => historyCurrentMarkup(row(id));
    const observations = id => historyObservationsMarkup(row(id));
    const status = id => primaryCIStatus(current(id));
    const collapsed = id => {
      const older = observations(id);
      assert.ok(older, `${id} should keep older records in a disclosure`);
      assert.doesNotMatch(older.slice(0, older.indexOf(">") + 1), /\bopen(?:\s|=|$)/);
      return simpleMarkupText(older);
    };

    const viewTask = task("VIEW-012"), viewCI = readTask(frame, viewTask).ci;
    assert.equal(status(viewTask.id), viewCI.status);
    assert.equal(viewCI.status, "skipped", "current skipped job must not be replaced by its old success");
    assert.match(current(viewTask.id), /PR #122/);
    assert.ok(collapsed(viewTask.id).includes("CI 成功"), "the old success remains available as an observation");
    assert.ok(current(viewTask.id).includes('data-ci="skipped"'));

    const simId = "task:viewer:sim:pr:122", deviceId = "task:viewer:device:pr:122";
    assert.equal(status(simId), readTask(frame, task(simId)).ci.status);
    assert.equal(status(simId), "unknown");
    assert.equal(status(deviceId), "success");
    assert.match(current(simId), /Sim \/ PR #122/);
    assert.match(current(deviceId), /Device \/ PR #122/);

    const paperId = "task:viewer:paper:pr:126", paperCI = readTask(frame, task(paperId)).ci;
    assert.equal(status(paperId), paperCI.status);
    assert.equal(status(paperId), "required");
    assert.ok(current(paperId).includes('data-ci="missing"'), "required missing job must stay visible in current CI");
  } finally {
    view.stop();
  }

  const hub = openView(false, "?project=hub&view=history");
  try {
    const currentOnly = historyArticleMarkup(hub.get("review-list").innerHTML, "HUB-026");
    assert.ok(currentOnly, "a validated current target renders without legacy observations");
    assert.equal(primaryCIStatus(historyCurrentMarkup(currentOnly)), "excluded");
    assert.equal(historyObservationsMarkup(currentOnly), "");
  } finally {
    hub.stop();
  }
});

test("a newer unknown target attempt stays primary over a successful older PR", () => {
  const rerun = structuredClone(frame);
  const selected = task("HUB-021");
  const target = rerun.state.ciEvidence.targets.find(row => row.taskId === selected.id);
  target.pr = 211;
  target.attempt = 2;
  target.runId = "demo-hub021-rerun";
  target.snapshotVersion = 2;
  const currentCI = readTask(rerun, selected).ci;
  assert.equal(currentCI.status, "unknown");
  assert.equal(currentCI.pr, 211);
  assert.equal(currentCI.attempt, 2);

  const rendered = historyHTML([selected], rerun, new Map(repositories.map(repo => [repo.id, repo]))).html;
  const row = historyArticleMarkup(rendered, selected.id);
  const primary = historyCurrentMarkup(row), older = historyObservationsMarkup(row);
  assert.equal(primaryCIStatus(primary), "unknown");
  assert.match(primary, /PR #211/);
  assert.match(primary, /試行 2/);
  assert.doesNotMatch(simpleMarkupText(primary), /CI 成功/);
  assert.match(older, /PR #21/);
  assert.match(simpleMarkupText(older), /CI 成功/);
});

test("stale CI history has no progress denominator or ETA", () => {
  const stale = structuredClone(frame);
  const selected = task("HUB-024");
  const snapshot = stale.state.ciEvidence.snapshots.find(row => row.taskId === selected.id);
  snapshot.observedAt = stale.now - 6 * 60_000;
  const currentCI = readTask(stale, selected).ci;
  assert.equal(currentCI.status, "stale");
  assert.equal(currentCI.progress, null);
  assert.equal(currentCI.etaMinutes, null);

  const rendered = historyHTML([selected], stale, new Map(repositories.map(repo => [repo.id, repo]))).html;
  const primary = historyCurrentMarkup(historyArticleMarkup(rendered, selected.id));
  assert.equal(primaryCIStatus(primary), "stale");
  assert.doesNotMatch(simpleMarkupText(primary), /\b\d+\/\d+\b|残り|ETA/);
});

test("a live tick keeps list row DOM identity, order and keyboard focus", () => {
  const {get, at, doc, stop} = openView(false, "?project=hub&view=progress&task=HUB-026");
  const original = [...get("task-list").children];
  const selected = original.find(el => el.dataset.task === "HUB-026");
  selected.focus();
  const startHTML = selected.innerHTML;
  at(80);
  assert.notEqual(selected.innerHTML, startHTML);
  assert.equal(doc.activeElement, selected);
  assert.equal(new URL(get("task-list").children[0].href, "http://localhost/").searchParams.get("view"), "overview");
  original.forEach((row, index) => assert.equal(get("task-list").children[index], row));
  stop();
});

test("related task links stay in detail and clock updates retain detail focus", () => {
  const {get, doc, at, stop, win} = openView(true,
    "?project=hub&view=overview&mode=task&task=HUB-025");
  assert.equal(get("task-detail").hidden, false);
  assert.match(get("page-name").textContent, /HUB-025/);
  assert.match(get("full-path").innerHTML, /HUB-024/);
  const clickRelated = id => {
    const event = new Event("click");
    Object.defineProperty(event, "target", {value:{closest:() => ({dataset:{focusTask:id}})}});
    get("full-path").dispatchEvent(event);
    assert.equal(get("task-detail").hidden, false);
    const query = new URLSearchParams(win.location.search);
    assert.equal(query.get("view"), "overview");
    assert.equal(query.get("mode"), "task");
    assert.equal(query.get("task"), id);
  };
  clickRelated("HUB-024");
  assert.match(get("page-name").textContent, /HUB-024/);
  get("full-path").focus();
  at(125);
  assert.equal(doc.activeElement, get("full-path"));
  assert.match(get("full-path").innerHTML, /HUB-021/);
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

test("Actions can run without inventing a Sim runner, while focus remains on its row", () => {
  const {get, doc, at, stop} = openView(false, "?project=viewer&view=progress");
  const simId = "task:viewer:sim:pr:122";
  const deviceId = "task:viewer:device:pr:122";
  const simRow = get("task-list").children.find(row => row.dataset.task === simId);
  const deviceRow = get("task-list").children.find(row => row.dataset.task === deviceId);
  assert.ok(simRow && deviceRow);
  simRow.focus();
  at(40);
  assert.equal(doc.activeElement, simRow);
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
  const {get, stop, win} = openView(true);
  const follow = (panel, id) => {
    assert.ok(panel.innerHTML.includes('data-focus-task="' + id + '"'), "missing route " + id);
    const event = new Event("click");
    Object.defineProperty(event, "target", {value:{closest:() => ({dataset:{focusTask:id}})}});
    panel.dispatchEvent(event);
    assert.equal(get("task-detail").hidden, false);
    const query = new URLSearchParams(win.location.search);
    assert.equal(query.get("view"), "overview");
    assert.equal(query.get("mode"), "task");
    assert.equal(query.get("task"), id);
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
  assert.match(get("task-context").innerHTML, /Device/);
  stop();
});

test("the mounted agent tab renders distinct runs and keeps progress tied to recorded checkpoints", t => {
  const {get, at, stop} = openView(false, "?project=hub&view=agents");
  t.after(stop);
  const map = get("agent-map");
  const group = id => map.innerHTML.split("</article>").find(part => part.includes(`data-task-id="${id}"`));
  const progress = () => group("HUB-026").match(/<div class="agent-progress">[\s\S]*?<\/ol>/)?.[0];
  assert.equal(get("agents").hidden, false);
  const initial = group("HUB-024");
  assert.equal((initial.match(/class="agent-entry agent-row"/g) || []).length, 2);
  assert.match(initial, /OpenAI \/ GPT-6\.2 sol @LLM-01/);
  assert.match(initial, /Anthropic \/ Claude Sonnet 4\.6 @WS-01/);
  assert.match(initial, /<dt>実行状態<\/dt><dd>承認待ち<\/dd>/);
  assert.match(initial, /<dt>役割<\/dt><dd>テスト<\/dd>/);
  assert.match(group("HUB-026"), /Xpotato Hub<svg[^>]+aria-hidden="true".*GitHub Projects<\/span> \/ HUB-026/);
  assert.match(group("HUB-027"), /ベンダー未記録 \/ モデル未記録 @WS-01/);
  assert.match(group("HUB-027"), /<dt>役割<\/dt><dd>未記録<\/dd>/);
  assert.match(group("HUB-027"), /agent-track" aria-hidden="true"><span><\/span><\/div><p>進捗未記録/);
  assert.doesNotMatch(group("HUB-027"), /aria-valuenow/);
  const before = progress();
  assert.match(before, /aria-valuemax="3" aria-valuenow="1"/);
  assert.match(before, /aria-current="step">不一致を照合/);

  at(35);
  const sync = group("HUB-026");
  assert.match(sync, /最終観測は実行中/);
  assert.equal((sync.match(/接続途絶/g) || []).length, 1);
  assert.doesNotMatch(sync, /段階|更新途絶/);
  assert.equal(progress(), before);
  assert.equal((group("HUB-027").match(/レビュー待ち/g) || []).length, 1);
  at(60);
  assert.equal((group("HUB-024").match(/class="agent-entry agent-row"/g) || []).length, 3);
  assert.equal(progress(), before);
});

test("an agent progress bar is full only when every checkpoint is explicitly complete", () => {
  const selected = task("HUB-026");
  const [{runKey}] = readTask(frame, selected).activity.runs;
  const render = checkpoints => agentMapHTML([selected], {
    ...frame, agentCardEvidence: new Map([[runKey, {checkpoints}]]),
  }, catalog);
  assert.match(render([{label:"検証ログを保存", state:"done"}]),
    /aria-valuemax="1" aria-valuenow="1" aria-valuetext="1件中1件完了"/);
  assert.match(render([{label:"検証ログを保存", state:"pending"}]), /aria-valuemax="1" aria-valuenow="0"/);
  assert.match(render([{label:"検証ログを保存"}]), /進捗未記録/);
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
  // Bounded history entry tests follow.
  assert.match(html, /08:59:30/);
  assert.match(html, /08:58:45/);
  assert.match(html, /demo\/hub-progress-panel/);
  assert.match(html, /親/);
});

test("project changes paginate explicitly, acknowledge the first-page cursor, and reload from it", async () => {
  const from = demoFrame(0).now - 7 * 24 * 60 * 60 * 1000;
  const longTitle = "依存関係の変更を確認してから、レビュー対象の差分と関連タスクを順番に照合する履歴です。".repeat(3);
  const first = historyEvents("hub", null, 100, 20, from + 60_000, longTitle);
  const second = historyEvents("hub", null, 80, 20, from + 40_000, "次ページ");
  const newest = eventCursor(first[0]);
  const calls = [];
  const readHistory = async request => {
    calls.push(structuredClone(request));
    if (request.before) return {events:second, hasMore:false, next:null};
    if (request.since) return {events:[], hasMore:false, next:null};
    return {events:first, hasMore:true, next:eventCursor(first.at(-1))};
  };
  const localStorage = new Map();
  const view = openView(false, "?project=hub&view=overview&mode=branch", {readHistory, localStorage});
  try {
    assert.equal(calls.length, 0, "mount and graph updates must not read history");
    view.get("project-changes-toggle").fire("click");
    await flushPromises();
    assert.deepEqual(calls[0], {projectId:"hub", taskId:null, from, since:null, before:null});
    const firstRows = historyRows(view.get("project-changes-rows"));
    assert.equal(firstRows.length, 20);
    assert.deepEqual(firstRows.map(row => row.dataset.eventSeq), first.map(event => String(event.seq)));
    assert.match(elementText(firstRows[0]), /731234/, "approval history must retain its exact revision");
    assert.equal(view.get("project-changes-ack").hidden, true, "the first page is not enough to acknowledge");

    view.get("project-changes-ack").fire("click");
    assert.equal(localStorage.size, 0, "an incomplete feed cannot be acknowledged");
    assert.equal(calls.length, 1, "More is the only way to read the next page");
    view.get("project-changes-more").fire("click");
    await flushPromises();
    assert.deepEqual(calls[1], {
      projectId:"hub", taskId:null, from, since:null, before:eventCursor(first.at(-1)),
    });
    const secondRows = historyRows(view.get("project-changes-rows"));
    assert.equal(secondRows.length, 20, "More replaces the visible page instead of appending without bound");
    assert.deepEqual(secondRows.map(row => row.dataset.eventSeq), second.map(event => String(event.seq)));
    assert.equal(view.get("project-changes-more").hidden, true);
    assert.equal(view.get("project-changes-ack").hidden, false);

    view.get("project-changes-ack").fire("click");
    assert.deepEqual(JSON.parse(localStorage.get("hub.demo.history.v1.hub")), newest,
      "acknowledgement stores the newest cursor from page one, not the last page");
    assert.equal(calls.length, 2, "acknowledgement itself does not trigger a read");
    view.get("project-changes-reload").fire("click");
    await flushPromises();
    assert.deepEqual(calls[2], {projectId:"hub", taskId:null, from:0, since:newest, before:null});
    assert.equal(historyRows(view.get("project-changes-rows")).length, 0);
  } finally {
    view.stop();
  }
});
