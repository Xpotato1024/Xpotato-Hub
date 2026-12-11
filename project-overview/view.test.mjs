import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {mount} from "./app.mjs";
import {historyPage} from "./domain/history.mjs";
import {demoCatalog} from "./application/demo-catalog.mjs";
import {tasks, edges, projects, repositories, demoFrame} from "./demo.mjs";
import {pathHTML, historyHTML, agentTrialCardHTML} from "./views.mjs";
import {prepareFrame, readTask} from "./application/progress.mjs";
import {readDemoHistory} from "./adapters/history-demo.mjs";
import {agentProviderLabel, esc, evidenceHTML} from "./ui/views.mjs";
import {taskLabelHTML} from "./ui/task-label.mjs";
import {taskCatalog} from "./application/task-scope.mjs";
import {mapLocation, reviewEntry, reviewLocation, reviewRoute} from "./application/review-route.mjs";
import {reviewTaskTitle, showReviewContext} from "./ui/review-context.mjs";
import {mountReviewLab} from "./simulation/ui/lab.mjs";
import {createHost, findAction, findAnyAction, findAncestorTag, findField} from "./simulation/ui/fake-dom.mjs";

const shell = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const frame = demoFrame(0);

test("local provider has a Japanese display label", () => {
  assert.equal(agentProviderLabel("local"), "ローカル");
});
const task = id => tasks.find(t => t.id === id);
const catalog = demoCatalog;

function progressLink(map, id) {
  const panel = map.get("agent-map");
  const key = "task-progress:" + id + ":link";
  const markup = [...panel.innerHTML.matchAll(/<a class="agent-task-focus" href="([^"]+)" data-focus-key="([^"]+)"/g)]
    .find(([, , focusKey]) => focusKey === key);
  assert.ok(markup, "missing progress detail link " + id);
  const link = map.doc.createElement("a");
  link.dataset.focusTask = id;
  link.dataset.focusKey = key;
  link.href = markup[1].replaceAll("&amp;", "&");
  panel.append(link);
  return link;
}

function followProgress(map, link) {
  const click = new Event("click", {cancelable:true});
  Object.defineProperty(click, "target", {value:link});
  map.get("agent-map").dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
}

const progressIds = map => [...map.innerHTML.matchAll(/class="agent-task-group" data-task-id="([^"]+)"/g)].map(match => match[1]);
const progressGroup = (map, id) => map.innerHTML.split(/(?=<details class="agent-task-group")/)
  .find(part => part.startsWith('<details class="agent-task-group" data-task-id="' + id + '"'));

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
    if (this.dataset.focusTask && (selector === "[data-focus-task]" ||
        (selector === "a[data-focus-task]" && this.tagName === "A"))) return this;
    return this.parentNode?.closest(selector) ?? null;
  }
  focus(options) { this.doc.activeElement = this; this.focusOptions = options; }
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
  deferSource = false,
  fetch = async () => ({ok:false})} = {}) {
  const doc = new EventTarget();
  const elements = new Map(Array.from(shell.matchAll(/ id="([^"]+)"/g), ([,id]) => {
    const element = new Element(doc);
    element.id = id;
    element.attributes.set("id", id);
    return [id, element];
  }));
  const get = id => elements.get(id) ?? elements.get("settings-links").children
    .flatMap(item => item.children).find(item => item.id === id);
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
  attach("settings-drawer", "settings-close", "settings-links");
  attach("project-filter", "filter-close", "filter-fields", "filter-reset", "filter-apply");
  get("settings-toggle").hidden = true;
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
  attach("task-breadcrumb", "task-overview");
  attach("branch-view", "open-task", "branch-plot", "branch-selection", "branch-detail");
  attach("branch-view", "project-changes");
  attach("task-detail", "task-context", "task-back", "full-path");
  attach("task-detail", "task-events");
  attach("progress", "agent-map");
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
  let refresh;
  const fixtureSnapshot = () => ({status:"ready", catalog, projects, tasks,
    frame:prepareFrame(demoFrame(Math.floor(now / 5000) * 5), tasks),
    capabilities:{decisions:true, ci:true, history:true, runs:true},
    readHistory:readHistory ?? readDemoHistory});
  const stop = mount(doc, win, {watch(_doc, _win, _source, callback) {
    refresh = callback;
    if (!deferSource) callback(fixtureSnapshot());
    return () => { refresh = undefined; };
  }});
  return {doc, get, stop, win, entries, scrollCalls, localStorage, sessionStorage,
    source(next) { refresh?.(next); },
    at(s) { now = s * 1000; refresh?.(fixtureSnapshot()); }};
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
    assert.ok(labels.some(label => label?.startsWith("CI検証中")) && labels.includes("作業中"));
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
  assert.match(get("branch-selection").innerHTML, /HUB-026/);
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
  assert.match(get("page-name").innerHTML, /HUB-026/);
  assert.match(get("page-name").innerHTML, new RegExp(task("HUB-026").title));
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
    const row = progressLink(map, id);
    assert.equal(row.tagName, "A");
    const destination = new URL(row.href, "http://localhost/");
    assert.equal(destination.searchParams.get("project"), "viewer");
    assert.equal(destination.searchParams.get("view"), "overview");
    assert.equal(destination.searchParams.get("mode"), "task");
    assert.equal(destination.searchParams.get("task"), id);
    map.win.scrollTo(0, 240);
    row.focus();
    followProgress(map, row);
    assert.equal(map.get("task-detail").hidden, false);
    assert.equal(map.get("progress").hidden, true);
    assert.match(map.get("page-name").innerHTML, /VIEW-014/);
    assert.match(map.get("page-name").innerHTML, new RegExp(task(id).title));
    assert.match(map.get("task-context").innerHTML, /Device/);
    assert.match(map.get("full-path").innerHTML, /task:viewer:device:pr:122/);
    const source = new URL(map.get("task-back").href, "http://localhost/");
    assert.equal(source.searchParams.get("project"), "viewer");
    assert.equal(source.searchParams.get("view"), "progress");
    assert.equal(source.searchParams.has("scope"), false);

    map.win.history.back();
    assert.equal(map.get("progress").hidden, false);
    assert.equal(map.doc.activeElement, row);
    assert.equal(map.win.scrollY, 240);
    map.win.history.forward();
    assert.equal(map.get("task-detail").hidden, false);
    assert.equal(new URLSearchParams(map.win.location.search).get("mode"), "task");
    map.stop();
  }
});

test("duplicate PR #122 tasks restore the latest source graph and exercise bookmarks return to the same detail", () => {
  for (const [taskId, repositoryId] of [
    ["task:viewer:sim:pr:122", "repo:viewer:sim"],
    ["task:viewer:device:pr:122", "repo:viewer:device"],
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
    const review = reviewRoute(task(taskId), readTask(frame, task(taskId)).review);
    assert.equal(review.repositoryId, repositoryId);
    assert.equal(review.prNumber, 122);
    const backHref = reviewBackHref(reviewLocation(review, taskId, "viewer"));
    const back = new URL(backHref, "http://localhost/");
    assert.equal(back.searchParams.get("project"), "viewer");
    assert.equal(back.searchParams.get("view"), "overview");
    assert.equal(back.searchParams.get("mode"), "task");
    assert.equal(back.searchParams.get("task"), taskId);
    assert.equal(back.hash, "#page-name");
    const returned = openView(true, backHref, {sessionStorage:map.sessionStorage});
    assert.equal(returned.get("task-detail").hidden, false);
    assert.equal(new URLSearchParams(returned.win.location.search).get("task"), taskId);
    assert.equal(returned.doc.activeElement, returned.get("page-name"));
    assert.equal(map.get("task-back").hidden, false);
    const source = new URL(map.get("task-back").href, "http://localhost/");
    assert.equal(source.searchParams.get("view"), "overview");
    assert.equal(source.searchParams.get("mode"), "branch");
    assert.equal(source.searchParams.get("task"), taskId);
    map.get("task-back").fire("click");
    assert.equal(map.get("task-detail").hidden, true);
    assert.equal(map.get("branch-view").hidden, false);
    assert.equal(zoomButton(map.get, "reset").textContent, "156%");
    assert.equal(map.get("branch-plot").scrollLeft, latestSourcePosition.left);
    assert.equal(map.get("branch-plot").scrollTop, latestSourcePosition.top);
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
  assert.match(controls.get("review-context").textContent, /record-viewer · PR #122/);
  assert.equal(controls.get("sample-link").hidden, false);
  const sample = new URL(controls.get("sample-link").href, "http://localhost/");
  assert.equal(showReviewContext(doc, sample.search).repositoryId, "repo:viewer:sim");
  assert.match(controls.get("review-context").textContent, /独立した公開サンプル/);
  assert.equal(controls.get("back-to-map").href, fallback.back + "#page-name");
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
  followProgress(map, progressLink(map, taskId));
  assert.doesNotMatch(shell, /id="task-review"/);
  const review = reviewRoute(task(taskId), readTask(frame, task(taskId)).review);
  const href = reviewLocation(review, taskId, "viewer");
  const {doc, host} = createHost();
  const controls = new Map(["review-context", "review-fallback", "sample-link", "back-to-map"]
    .map(id => [id, doc.createElement("div")]));
  controls.set("review-lab", host);
  doc.getElementById = id => controls.get(id);
  const target = showReviewContext(doc, new URL(href, "http://localhost/").search);
  assert.ok(target);
  const lab = mountReviewLab(host, {
    taskId: target.taskId, fixedTask: true, taskTitle: reviewTaskTitle(target),
  });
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
  assert.equal(returned.doc.activeElement, returned.get("page-name"));
  returned.stop();
  map.stop();
});

test("the document opens on the graph and exposes three peer destinations", () => {
  assert.match(shell, /<html lang="ja">/);
  assert.doesNotMatch(shell, /class="demo-label"|id="clock-toggle"|id="map-interval"/);
  assert.doesNotMatch(shell, /<(?:script|link)[^>]+(?:src|href)="https?:/);
  const {get, stop} = openView();
  const links = get("nav").children;
  assert.deepEqual(links.map(link => link.dataset.page), ["overview", "progress", "history"]);
  assert.equal(links[0].getAttribute("aria-current"), "page");
  assert.equal(links[0].getAttribute("aria-label"), "概要（分岐図）");
  assert.match(links[0].innerHTML, /class="nav-label-compact" aria-hidden="true">概要</);
  assert.equal(get("progress").hidden, true);
  assert.equal(get("branch-view").hidden, false);
  links[1].fire("click");
  assert.equal(get("branch-view").hidden, true);
  assert.equal(get("progress").hidden, false);
  assert.match(get("agent-map").innerHTML, /aria-label="実行の記録はありません"/);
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

test("the settings drawer reveals management only when the route confirms availability", async () => {
  assert.match(shell, /<header class="hub-header mast">[\s\S]*?<button id="settings-toggle"[^>]+aria-label="設定メニュー"[^>]+hidden>/);
  assert.match(shell, /<dialog id="settings-drawer"[^>]+aria-labelledby="settings-title">/);
  assert.doesNotMatch(shell, /desk-link|タスクデスクへ/);
  for (const [status, available] of [[200, true], [200, false], [404, false], [null, false]]) {
    const requests = [];
    const {doc, get, win, stop} = openView(true, "/project/", {fetch:async (path, options) => {
      requests.push([path, options.method, options.redirect]);
      if (status === null) throw new Error("offline");
      return {ok:status === 200, headers:new Headers(available ? {"X-Hub-Local-Management":"available"} : {})};
    }});
    try {
      const drawer = get("settings-drawer");
      const toggle = get("settings-toggle");
      assert.equal(toggle.hidden, false);
      assert.equal(get("settings-management").hidden, true);
      await Promise.resolve();
      assert.deepEqual(requests, [["/management", "HEAD", "error"]]);
      assert.equal(get("settings-management").hidden, !available);
      assert.equal(get("settings-management-unavailable").hidden, available);
      assert.equal(get("overview-link").getAttribute("aria-current"), "page");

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
    const [overview, go] = get("nav").children;
    assert.equal(overview.getAttribute("aria-current"), "page");
    assert.equal(get("branch-view").hidden, false);
    go.fire("click");
    assert.equal(get("progress").hidden, false);
    assert.equal(get("overview-link").getAttribute("aria-current"), "location");
    assert.equal(win.location.pathname, "/project/index.html");
    get("settings-toggle").fire("click");
    assert.equal(get("settings-drawer").open, true);
    win.history.back();
    assert.equal(get("settings-drawer").open, false);
    assert.equal(get("branch-view").hidden, false);
    assert.equal(new URLSearchParams(win.location.search).get("task"), "HUB-025");
    assert.equal(overview.getAttribute("aria-current"), "page");
    assert.equal(get("overview-link").getAttribute("aria-current"), "page");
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
  assert.equal(plain.get("progress").hidden, true);
  plain.stop();

  const projectList = openView(false, "?project=viewer&view=progress");
  assert.equal(projectList.get("progress").hidden, false);
  assert.equal(progressIds(projectList.get("agent-map")).length,
    tasks.filter(item => item.projectId === "viewer").length);
  assert.equal(projectList.get("scope-control")?.hidden ?? true, true);
  assert.equal(new URLSearchParams(projectList.win.location.search).has("scope"), false);
  projectList.stop();

  const retired = openView(false, "?project=viewer&view=agents&scope=task");
  assert.equal(retired.get("branch-view").hidden, false);
  assert.equal(retired.get("task-detail").hidden, true);
  assert.equal(retired.get("progress").hidden, true);
  retired.stop();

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
  assert.match(detail.get("page-name").innerHTML, /HUB-024/);
  assert.match(detail.get("page-name").innerHTML, new RegExp(task("HUB-024").title));
  assert.ok(detail.get("task-overview").href.includes("mode=branch"));
  detail.stop();
});

test("project navigation stays project-wide and browser history restores each page", () => {
  const {get, win, stop} = openView();
  const primary = get("nav").children;
  const currentPage = () => primary
    .find(link => link.getAttribute("aria-current") === "page")?.dataset.page;
  const select = page => primary.find(link => link.dataset.page === page).fire("click");

  select("progress");
  assert.equal(currentPage(), "progress");
  let query = new URLSearchParams(win.location.search);
  assert.equal(query.get("view"), "progress");
  assert.equal(query.has("scope"), false);
  assert.equal(progressIds(get("agent-map")).length, tasks.filter(item => item.projectId === "hub").length);

  select("history");
  assert.equal(currentPage(), "history");
  win.history.back();
  assert.equal(currentPage(), "progress");
  win.history.back();
  assert.equal(currentPage(), "overview");
  win.history.forward();
  assert.equal(currentPage(), "progress");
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
  assert.match(waiting, /完了待ち|未充足/);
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
  const map = openView(false, "?view=progress");
  const {get, stop, win} = map;
  const project = get("project");
  const nav = get("nav").children;
  const select = value => { project.value = value; project.fire("change"); };
  select("viewer");
  assert.deepEqual(new Set(progressIds(get("agent-map"))),
    new Set(tasks.filter(task => task.projectId === "viewer").map(task => task.id)));
  nav.find(button => button.dataset.page === "history").fire("click");
  assert.doesNotMatch(get("review-list").innerHTML, /HUB-0/);
  select("*");
  assert.match(get("review-list").innerHTML, /HUB-021/);
  nav.find(button => button.dataset.page === "progress").fire("click");
  const sourceTask = new URLSearchParams(win.location.search).get("task");
  followProgress(map, progressLink(map, "HUB-025"));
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
    assert.match(current(simId), /Sim · PR #122/);
    assert.match(current(deviceId), /Device · PR #122/);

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

  const rendered = historyHTML([selected], rerun,
    {...demoCatalog, repos:new Map(repositories.map(repo => [repo.id, repo]))}).html;
  const row = historyArticleMarkup(rendered, selected.id);
  const primary = historyCurrentMarkup(row);
  const older = rendered.split("</article>").find(article => article.includes("評価対象 PR 未確認"));
  const groupKey = JSON.stringify([selected.repositoryId, currentCI.pr, currentCI.revision, currentCI.sha]);
  assert.ok(row.includes('data-history-key="ci-group:' + esc(groupKey) + '"'));
  assert.ok(older.includes('data-history-key="unbound-task:' + esc(JSON.stringify(selected.id)) + '"'));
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

  const rendered = historyHTML([selected], stale,
    {...demoCatalog, repos:new Map(repositories.map(repo => [repo.id, repo]))}).html;
  const primary = historyCurrentMarkup(historyArticleMarkup(rendered, selected.id));
  assert.equal(primaryCIStatus(primary), "stale");
  assert.doesNotMatch(primary, /ci-completion|ci-track|ci-estimate/);
});

test("compact CI keeps the completion evidence and puts all job details behind a stable disclosure", () => {
  const current = readTask(frame, task("HUB-024")).ci;
  const extraJob = {id:"extra", name:"追加の検証", status:"failure", at:current.observedAt};
  const failed = {...current, status:"failure", remediation:"started", etaMinutes:null,
    jobs:[...current.jobs, extraJob], progress:{done:2, total:6, passed:1}};
  const html = evidenceHTML(failed, frame.now, "HUB-024");
  const summary = html.match(/<summary[^>]*>.*?<\/summary>/)[0];
  const body = html.split("</summary>")[1];
  assert.match(summary, /PR #24.*data-ci="failure".*CI失敗 · 対応中/);
  assert.match(summary, /class="ci-track" aria-hidden="true".*<span>完了 2\/6<\/span>/);
  assert.match(summary, /class="ci-status" data-ci="failure"><svg/);
  assert.equal((summary.match(/<span>完了 2\/6<\/span>/g) ?? []).length, 1);
  assert.match(summary, /aria-label="PR #24 CI失敗 · 対応中 ジョブ完了 2\/6 CI の詳細"/);
  assert.doesNotMatch(summary, /合成データ|試行|追加の検証|datetime|ci-estimate/);
  assert.match(body, new RegExp("<code>" + failed.sha + "</code>"));
  assert.match(body, /<li><strong>追加の検証<\/strong><span class="ci-job-state" data-ci="failure">失敗<\/span><span class="ci-job-time">/);
  assert.equal((body.match(/<li>/g) ?? []).length, 6);
  assert.match(body, /<time datetime=.*JST/);
  assert.match(body, /成功 1 件/);
  const allFailed = evidenceHTML({...failed, jobs:[extraJob], progress:{done:1, total:1, passed:0}}, frame.now, "HUB-024");
  assert.match(allFailed, /class="ci-completion" data-ci="failure"/);
  assert.match(allFailed, /<span>完了 1\/1<\/span>/);
  assert.match(allFailed, /成功 0 件/);
  const key = markup => markup.match(/data-detail-key="([^"]+)"/)[1];
  assert.equal(key(html), key(evidenceHTML({...current, attempt:2}, frame.now, "HUB-024")));
  const unknown = evidenceHTML({...current, status:"unknown", progress:null, etaMinutes:null}, frame.now, "HUB-024");
  assert.match(unknown, /data-ci="unknown".*CI未確認/);
  assert.doesNotMatch(unknown, /ci-track|ci-estimate/);
});

test("a demo tick updates cards while preserving task identity and order", () => {
  const {get, at, stop} = openView(false, "?project=hub&view=progress&task=HUB-026");
  const panel = get("agent-map");
  const before = progressIds(panel);
  const html = panel.innerHTML;
  at(80);
  assert.notEqual(panel.innerHTML, html);
  assert.deepEqual(progressIds(panel), before);
  stop();
});

test("related task links stay in detail and clock updates retain detail focus", () => {
  const {get, doc, at, stop, win} = openView(true,
    "?project=hub&view=overview&mode=task&task=HUB-025");
  assert.equal(get("task-detail").hidden, false);
  assert.match(get("page-name").innerHTML, /HUB-025/);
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
  assert.match(get("page-name").innerHTML, /HUB-024/);
  get("full-path").focus();
  at(125);
  assert.equal(doc.activeElement, get("full-path"));
  assert.match(get("full-path").innerHTML, /HUB-021/);
  stop();
});

test("ready snapshot replaces the loading status without a demo clock", () => {
  const {get, at, stop} = openView();
  assert.equal(get("source-status").hidden, true);
  assert.equal(get("clock-time"), undefined);
  at(5);
  assert.equal(get("source-status").hidden, true);
  stop();
});

test("loading, unavailable and error never claim a known empty result or rewrite the route", () => {
  const view = openView(false, "?view=progress", {deferSource:true});
  const empty = status => ({status, catalog:taskCatalog({}), projects:[], tasks:[],
    frame:prepareFrame({now:frame.now, state:{now:frame.now}}, []),
    capabilities:{decisions:false, ci:false, history:false, runs:false}});
  const original = view.win.location.search;
  assert.match(view.get("source-status").textContent, /確認しています/);
  assert.equal(view.get("result-count").textContent, "");
  view.source(empty("unavailable"));
  assert.match(view.get("source-status").textContent, /接続できません/);
  assert.equal(view.get("result-count").textContent, "");
  view.win.dispatchEvent(new Event("popstate"));
  assert.equal(view.get("result-count").textContent, "");
  view.source(empty("ready"));
  assert.equal(view.get("source-status").hidden, true);
  assert.equal(view.get("result-count").textContent, "タスク 0 件");
  view.source(empty("error"));
  assert.match(view.get("source-status").textContent, /読み込めません/);
  assert.equal(view.get("result-count").textContent, "");
  assert.equal(view.win.location.search, original);
  view.stop();
});

test("switching from a local source to an explicit fixture clears local stale eligibility", t => {
  const view = openView(false, "?view=progress", {deferSource:true});
  t.after(view.stop);
  view.source({status:"ready", source:"local", catalog:taskCatalog({}), projects:[], tasks:[],
    frame:prepareFrame({now:frame.now, state:{now:frame.now}}, [])});
  view.source({status:"transient"});
  assert.match(view.get("source-stale").textContent, /前回のデータ/);
  view.at(0);
  assert.equal(view.get("source-stale").textContent, "");
  assert.equal(view.get("progress").hidden, false);
  view.source({status:"transient"});
  assert.equal(view.get("source-stale").textContent, "");
  assert.match(view.get("source-status").textContent, /読み込めません/);
  assert.equal(view.get("progress").hidden, true);
});

test("Back during a source outage preserves the recovered task's return link", t => {
  const map = openView(false, "?project=hub&view=progress&task=HUB-024");
  t.after(map.stop);
  const {doc, get, win} = map;
  get("nav").children.find(link => link.dataset.page === "overview").fire("click");
  const overview = win.location.href;
  get("open-task").fire("click");
  const firstTask = win.location.href;
  const related = doc.createElement("button");
  related.dataset.focusTask = "HUB-025";
  const click = new Event("click", {cancelable:true});
  Object.defineProperty(click, "target", {value:related});
  get("full-path").dispatchEvent(click);
  assert.equal(new URL(win.location.href).searchParams.get("task"), "HUB-025");

  map.source({status:"error"});
  win.history.back();
  assert.equal(win.location.href, firstTask);
  assert.equal(get("task-detail").hidden, true);
  assert.equal(get("filter-toggle").disabled, true);
  map.at(5);
  assert.equal(get("task-detail").hidden, false);
  get("task-back").fire("click");
  assert.equal(win.location.href, overview);
});

test("local task shows stored status while run and CI projections remain unconnected", () => {
  const view = openView(false, "?view=overview", {deferSource:true});
  const project = {id:"hub-project-" + "a".repeat(64), name:"現場の案件", origin:{kind:"hub"}};
  const task = {id:"local-1", hubTaskId:"local-1", code:"local-1", title:"記録済みタスク",
    projectId:project.id, edgesKnown:false, ledgerStatus:"作業中"};
  const now = frame.now;
  view.source({status:"ready", catalog:taskCatalog({projects:[project], tasks:[task]}),
    projects:[project], tasks:[task], frame:prepareFrame({now, state:{now}}, [task]),
    capabilities:{decisions:false, ci:false, history:false, runs:false}});
  assert.equal(view.get("source-status").hidden, true);
  assert.equal(view.get("branch-view").hidden, false);
  assert.match(view.get("branch-detail").innerHTML, /台帳上の状態　作業中/);
  assert.match(view.get("branch-detail").innerHTML, /PR・CI の評価記録はこの接続では利用できません/);
  const progress = view.get("nav").children.find(link => link.dataset.page === "progress");
  progress.fire("click");
  assert.match(view.get("agent-map").innerHTML, /実行の記録は未接続/);
  assert.match(view.get("agent-map").innerHTML, /PR・CI の評価記録は未接続/);
  view.stop();
});

test("renders literal text safely and keeps historical CI outside activity rows", () => {
  const literal = {...task("HUB-021"), title:"<task & repo>"};
  const row = taskLabelHTML(literal, catalog);
  assert.match(row, /&lt;task &amp; repo&gt;/);
  assert.doesNotMatch(row, /CI 成功/);
  const history = historyHTML([literal], frame, {...demoCatalog, repos:new Map()});
  assert.equal(history.count, 1);
  assert.match(history.html, /CI 成功/);
  assert.match(pathHTML(task("HUB-025"), frame, catalog), /予定|計画/);
  assert.match(pathHTML(task("HUB-025"), frame, catalog), /08:59:30/);
});


test("layout shell exposes stable list context and keyboard-scrollable detail", () => {
  assert.match(shell, /id="filter-summary"/);
  assert.match(shell, /id="full-path" class="full-path" role="region"[^>]*tabindex="0"/);
});

test("full detail includes every run", () => {
  const current = task("HUB-024");
  const later = demoFrame(80);
  const detail = pathHTML(current, later, catalog);
  for (const runId of ["run-hub024-llm-01", "run-hub024-ws-01", "run-hub024-cloud-01"]) {
    assert.ok(detail.includes(runId), "missing full-detail run " + runId);
  }
  assert.match(detail, /class="stage-content"/);
});

test("same-project #122 tasks keep their separate Hub IDs and explicit edge reason", () => {
  const sim = task("task:viewer:sim:pr:122");
  const device = task("task:viewer:device:pr:122");
  const paper = task("task:viewer:paper:pr:126");
  assert.ok(sim && device && paper);
  assert.notEqual(sim.id, device.id);
  assert.equal(sim.code, device.code);
  const simRow = taskLabelHTML(sim, catalog);
  const deviceRow = taskLabelHTML(device, catalog);
  assert.match(simRow, /VIEW-013.*デモ研究者 \/ 実験レポート/);
  assert.match(deviceRow, /VIEW-014.*デモ研究者 \/ 実験レポート/);
  assert.doesNotMatch(simRow + deviceRow, /#122/);
  const detail = pathHTML(paper, frame, catalog);
  assert.match(detail, /Sim · PR #122 → Paper #126/);
  assert.match(detail, /Sim の検証結果が確定してから Paper の測定条件を更新する。/);
});

test("Actions can run without inventing a Sim runner", () => {
  const {get, at, stop} = openView(false, "?project=viewer&view=progress");
  at(40);
  const sim = progressGroup(get("agent-map"), "task:viewer:sim:pr:122");
  const device = progressGroup(get("agent-map"), "task:viewer:device:pr:122");
  assert.match(sim, /aria-label="実行の記録はありません"/);
  assert.match(sim, /data-ci="running"/);
  assert.doesNotMatch(sim, /agent-row|LLM-01|WS-01|クラウド/);
  assert.match(device, /agent-row/);
  stop();
});

test("long task text stays available to assistive labels and selected details", () => {
  const longTitle = "Long task title with evidence and context ".repeat(12);
  const selected = {...task("task:viewer:paper:pr:126"), title:longTitle};
  const row = taskLabelHTML(selected, catalog);
  assert.ok(row.includes(longTitle));
  const detail = pathHTML(selected, frame, {...catalog, byId:new Map(catalog.byId).set(selected.id, selected)});
  assert.ok(detail.includes(longTitle));
});

test("the map opens the exact repository task and follows both sides of the Hub join", () => {
  const map = openView(true);
  const {get, stop, win} = map;
  const follow = (panel, id) => {
    if (panel === get("agent-map")) return followProgress(map, progressLink(map, id));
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
  const mapTab = get("nav").children.find(button => button.dataset.page === "progress");
  mapTab.fire("click");
  for (const name of ["OpenAI", "Anthropic", "Google"]) assert.match(get("agent-map").innerHTML, new RegExp(name));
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

test("the mounted progress tab renders distinct runs and keeps progress tied to recorded checkpoints", t => {
  const {get, at, stop} = openView(false, "?project=hub&view=progress");
  t.after(stop);
  const map = get("agent-map");
  const group = id => progressGroup(map, id);
  const progress = () => group("HUB-026").match(/<div class="agent-progress">[\s\S]*?<\/ol>/)?.[0];
  assert.equal(get("progress").hidden, false);
  const initial = group("HUB-024");
  assert.equal((initial.match(/class="agent-entry agent-row"/g) || []).length, 2);
  assert.match(initial, /OpenAI\/GPT-6\.2 sol @ LLM-01/);
  assert.match(initial, /Anthropic\/Claude Sonnet 4\.6 @ WS-01/);
  assert.match(initial, /<dt>実行状態<\/dt><dd>承認待ち<\/dd>/);
  assert.match(initial, /<dt>役割<\/dt><dd>テスト<\/dd>/);
  assert.match(group("HUB-026"), /同期確認[\s\S]*HUB-026[\s\S]*Xpotato Hub<svg[^>]+aria-hidden="true".*GitHub Projects<\/span>/);
  assert.match(group("HUB-027"), /ベンダー未記録\/モデル未記録 @ WS-01/);
  assert.match(group("HUB-027"), /<dt>役割<\/dt><dd>未記録<\/dd>/);
  assert.match(group("HUB-027"), /<div class="agent-progress"><p>進捗未記録<\/p>/);
  assert.doesNotMatch(group("HUB-027"), /agent-checkpoints/);
  assert.match(initial, /data-interval="underway"/);
  const before = progress();
  assert.equal((before.match(/data-interval="upcoming"/g) || []).length, 2);
  assert.match(before, /aria-current="step">.*?<span class="agent-checkpoint-label">不一致を照合<\/span><span class="sr-only"> 現在<\/span>/);

  at(35);
  const sync = group("HUB-026");
  assert.match(sync, /最終観測は実行中/);
  assert.match(sync, /data-trial-shape="stale"/);
  assert.equal((sync.match(/<dl class="agent-facts">([^]*?)<\/dl>/)[1].match(/接続途絶/g) || []).length, 1);
  assert.doesNotMatch(sync, /段階|更新途絶/);
  assert.equal(progress(), before);
  assert.equal((group("HUB-027").match(/レビュー待ち/g) || []).length, 1);
  at(60);
  assert.equal((group("HUB-024").match(/class="agent-entry agent-row"/g) || []).length, 3);
  assert.equal(progress(), before);
});

test("local identity survives missing vendor and expired observations without implying availability", () => {
  const [run] = readTask(frame, task("VIEW-012")).activity.runs;
  const {model} = frame.agentCardEvidence.get(run.runKey);
  const html = agentTrialCardHTML({...run, freshness:"expired", alias:"Other", runner:"Other"},
    "VIEW-012", frame.now, {model});
  const identity = "ローカル/Qwen4-35b-a3b @ LLM-01";
  assert.ok(html.includes('<strong class="agent-identity">' + identity + '</strong>'));
  assert.ok(html.includes('aria-label="実行の詳細: ' + identity + '"'));
  assert.match(html, /最終観測は実行中.*更新途絶/);
  assert.doesNotMatch(html, /Other|>実行中<|接続中/);
});

test("raw IDs are visible only in initially collapsed disclosures, and CI and PR use their own timestamps", () => {
  const selected = task("HUB-024");
  const html = pathHTML(selected, frame, catalog);
  const map = readTask(frame, selected).activity.runs.map(run =>
    agentTrialCardHTML(run, selected.id, frame.now, frame.agentCardEvidence.get(run.runKey))).join("");
  const text = markup => markup.replace(/<[^>]*>/g, " ");
  const closedText = markup => text(markup.replace(/<details\b[^>]*>[\s\S]*?<\/details>/g, ""));
  for (const run of readTask(frame, selected).activity.runs) {
    for (const id of [run.runKey, run.sessionId]) {
      for (const panel of [html, map]) {
        assert.ok(text(panel).includes(id), "missing technical identifier");
        assert.ok(!closedText(panel).includes(id), "identifier outside a disclosure");
        assert.doesNotMatch(panel, /<details\b[^>]*\sopen[\s=>]/);
      }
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

test("task history expands on demand, retaining rows and the exclusive cursor on retry", async () => {
  const taskId = "HUB-024";
  const events = historyEvents("hub", taskId, 22, 22, 60000);
  events[20].at = events[19].at;
  events[21].seq = events[0].seq;
  const calls = [];
  const readHistory = async request => {
    calls.push(request);
    if (calls.length === 2) throw new Error("offline");
    return historyPage(request, request.before ? events.slice(20) : events.slice(0, 21));
  };
  const view = openView(false, "?project=hub&view=overview&mode=task&task=" + taskId, {readHistory});
  const get = name => view.get("task-events-" + name);
  const rows = () => historyRows(get("rows"));
  try {
    assert.equal(calls.length, 0);
    get("toggle").fire("click");
    await flushPromises();
    assert.deepEqual(calls, [{projectId:"hub", taskId, from:0, since:null, before:null}]);
    assert.equal(rows().length, 20);
    const first = rows()[0];
    get("more").focus();
    get("more").fire("click");
    assert.equal(get("status").focusOptions.preventScroll, true);
    get("more").fire("click");
    await flushPromises();
    assert.equal(calls.length, 2);
    assert.equal(rows()[0], first);
    assert.equal(get("reload").textContent, "再試行");
    get("reload").fire("click");
    await flushPromises();
    assert.deepEqual(calls[1].before, {projectId:"hub", taskId, at:41000, seq:3});
    assert.deepEqual(calls[2], calls[1]);
    assert.equal(rows()[0], first);
    assert.deepEqual(rows().map(row => row.dataset.eventSeq), events.slice(0, 21).map(e => String(e.seq)));
    assert.equal(get("more").hidden, true);
    get("toggle").fire("click");
    get("toggle").fire("click");
    assert.equal(calls.length, 3);
    get("reload").fire("click");
    await flushPromises();
    assert.equal(calls[3].before, null);
    assert.equal(rows().length, 20);
  } finally {
    view.stop();
  }
});

test("switching projects clears task history and isolates a late reload failure", async t => {
  const calls = [];
  const pending = Promise.withResolvers();
  const readHistory = async ({projectId, taskId, before}) => {
    calls.push([projectId, taskId, before]);
    if (calls.length === 2) return pending.promise;
    const events = [{projectId, taskIds:[taskId], seq:calls.length, at:frame.now, kind:"change", title:projectId + " event"}];
    return {events, hasMore:false, next:null};
  };
  const {get, win, stop} = openView(false, "?project=hub&view=overview&mode=task&task=HUB-024", {readHistory});
  t.after(stop);
  const rows = get("task-events-rows"), status = get("task-events-status");
  get("task-events-toggle").fire("click");
  await flushPromises();
  assert.match(elementText(rows), /hub event/);
  get("task-events-reload").fire("click");

  get("filter-toggle").fire("click");
  const inputs = descendants(get("filter-fields")).filter(node => node.dataset.filterField === "project");
  for (const input of inputs.filter(node => node.checked || node.value === "hub:viewer")) {
    input.checked = input.value === "hub:viewer";
    input.fire("change");
  }
  get("filter-apply").fire("click");
  const id = new URLSearchParams(win.location.search).get("task");
  assert.equal(task(id)?.projectId, "viewer");
  assert.equal(rows.children.length, 0);
  assert.equal(status.textContent, "");
  get("open-task").fire("click");
  assert.equal(get("task-events").hidden, false);
  assert.equal(get("task-events-body").hidden, true);
  const hub = ["hub", "HUB-024", null];
  assert.deepEqual(calls, [hub, hub]);
  get("task-events-toggle").fire("click");
  await flushPromises();
  assert.match(elementText(rows), /viewer event/);
  pending.reject(new Error("old scope"));
  await flushPromises();
  assert.deepEqual(calls, [hub, hub, ["viewer", id, null]]);
  assert.equal(status.textContent, "履歴 · 1 件");
  assert.match(elementText(rows), /viewer event/);
  assert.doesNotMatch(elementText(rows), /hub event/);
});
