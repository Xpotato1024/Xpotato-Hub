import {readWorkRoute, readWorkRows, workFilters, workLocation, workViews} from "./application/work.mjs";
import {createUiSource, watchUiSource} from "./application/ui-source.mjs";
import {taskCatalog} from "./application/task-scope.mjs";
import {mountHubHeader} from "./ui/project-filter.mjs";
import {esc, projectNameHTML} from "./ui/project-label.mjs";
import {taskScopeHTML, taskTitleHTML} from "./ui/task-label.mjs";
import {filterGroups, filterSummary, commonFilters, hasEmptySelection} from "./application/filters.mjs";
import {mapLink} from "./application/map-route.mjs";
import {ownerName} from "./application/task-scope.mjs";

export function mount(doc, win, {uiSource = createUiSource(win), watch = watchUiSource,
  snapshot: initialSnapshot} = {}) {
const window = win;
const history = win.history;
const sessionStorage = win.sessionStorage;
const el = id => doc.getElementById(id);
const heading = el("work-title");
const search = el("work-search");
const query = el("work-query");
let catalog = taskCatalog({});
let projects = [];
let tasks = [];
let frame = {now:Date.now(), byTask:new Map()};
let capabilities = {decisions:false, ci:false, history:false};
let sourceStatus = "loading";
let lastLocal;
let initialRender = true;
const readLocation = () => {
  const route = readWorkRoute(new URLSearchParams(win.location.search), projects);
  return {...route, filters:workFilters(route, projects)};
};
let route = readLocation();

function element(tag, value, className) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  node.textContent = value;
  return node;
}

function link(label, href, className) {
  const anchor = element("a", label, className);
  anchor.href = href;
  return anchor;
}

function projectRow({project, label, count, href}) {
  const row = element("li", "", "work-card");
  const anchor = link("", href, "work-project-link");
  const title = element("h2", "");
  title.innerHTML = project ? esc(ownerName(catalog.owners.get(project.ownerId))) + " / " + projectNameHTML(project) : esc(label);
  anchor.dataset.focusKey = "project:" + (project?.id ?? label);
  anchor.append(title, element("span", `タスク ${count} 件`, "work-meta"));
  row.append(anchor);
  return row;
}

function taskRow(task) {
  const {decision, detailHref} = task;
  const row = element("li", "", "work-card work-task");
  row.dataset.task = task.id;
  const scope = element("p", "", "hub-task-scope");
  scope.innerHTML = taskScopeHTML(task, catalog);
  const heading = element("h2", "");
  const title = link("", detailHref, "work-task-link hub-task-title");
  title.innerHTML = taskTitleHTML(task, catalog);
  title.dataset.focusKey = "work-task:" + task.id;
  heading.append(title);
  row.append(heading, scope);
  if (task.ledgerStatus) row.append(element("p", "台帳上の状態　" + task.ledgerStatus, "work-ledger-status"));
  if (decision) {
    if (route.view === "attention") {
      row.append(element("p", decision.status === "pending" ? "判断待ち" : "処理済み", "work-decision-label"));
    }
    row.append(element("p", decision.question), element("p", decision.nextAction));
  }
  return row;
}

function render({refresh = false} = {}) {
  const {view, filters} = route;
  const title = workViews[view];
  const rows = readWorkRows(route, catalog, tasks, frame, projects);
  const groups = filterGroups(catalog, frame, view);
  const countLabel = {attention: "判断事項", projects: "プロジェクト", search: "タスク"};
  const emptyMessage = {attention: "人の判断を待つ項目はありません。", projects: "表示するプロジェクトがありません。", search: "条件に一致するタスクがありません。"};

  doc.title = `${title} · Xpotato Hub`;
  heading.textContent = title;
  search.hidden = view !== "search";
  if (!refresh || doc.activeElement !== query) query.value = route.query;
  header.setFilters(groups, filters);
  const common = commonFilters(filters);
  const map = mapLink({view:"overview", mode:"branch", filters:common});
  el("hub-logo").href = map;
  header.setDestinations(view, key => key === "overview" ? map : workLocation({view:key, filters:common}));

  const count = view === "projects" ? rows.filter(row => row.project).length : rows.length;
  el("work-count").textContent = view === "attention" && !capabilities.decisions ?
    "判断事項の記録はこの接続では利用できません" : `${countLabel[view]} ${count} 件`;
  el("work-scope").textContent = filterSummary(groups, filters);
  el("work-results").replaceChildren(...rows.map(view === "projects" ? projectRow : taskRow));
  el("work-results").hidden = !rows.length;
  el("work-empty").hidden = !!rows.length;
  el("work-empty-message").textContent = view === "attention" && !capabilities.decisions ?
    "判断事項の記録はまだ接続されていません。タスクはプロジェクト一覧または全タスク検索から確認できます。" :
    hasEmptySelection(groups, filters) ? "選択なしの条件があるため、結果は 0 件です。" : emptyMessage[view];
  el("work-reset").hidden = !Object.keys(filters).length && !route.query;
}

function focusHeading() {
  window.scrollTo(0, 0);
  heading.focus({preventScroll: true});
}

function remember() {
  const workPosition = {y:window.scrollY, focus:doc.activeElement?.dataset?.focusKey || doc.activeElement?.id};
  history.replaceState({workPosition}, "");
}

function restore() {
  const position = history.state?.workPosition;
  if (!position) return false;
  const target = el(position.focus) ?? [...doc.querySelectorAll("[data-focus-key]")].find(item => item.dataset.focusKey === position.focus);
  (target ?? heading).focus({preventScroll:true});
  window.scrollTo(0, position.y);
  return true;
}

function go(destination) {
  if (sourceStatus !== "ready") return;
  const href = workLocation(destination);
  if (href !== workLocation(route)) { remember(); history.pushState(null, "", href); }
  route = readLocation();
  render();
}

const header = mountHubHeader(doc, {win, apply(filters) {
  go({...route, filters});
}});

for (const view of Object.keys(workViews)) {
  const anchor = header.destinations.get(view);
  anchor.addEventListener("click", event => {
    if (sourceStatus !== "ready") return;
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    header.dismiss();
    go({view, filters:commonFilters(route.filters)});
    focusHeading();
  });
}

search.addEventListener("submit", event => {
  event.preventDefault();
  go({...route, query: query.value.trim()});
});
el("work-clear-query").addEventListener("click", () => {
  go({...route, query: ""});
  query.focus();
});
el("work-reset").addEventListener("click", () => {
  go({...route, filters:{}, query:""});
  if (route.view === "search") query.focus();
  else focusHeading();
});
window.addEventListener("popstate", () => {
  const previous = route.view;
  const focusInResults = el("work-results").contains(doc.activeElement) || doc.activeElement === el("work-reset");
  header.dismiss();
  route = readLocation();
  if (sourceStatus === "ready") render();
  if (!restore() && (previous !== route.view || focusInResults)) focusHeading();
});

el("work-results").addEventListener("click", event => {
  const anchor = event.target.closest("a");
  if (!anchor || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  anchor.focus({preventScroll:true});
  remember();
  try {
    const url = new URL(anchor.href);
    if (anchor.matches(".work-task-link")) sessionStorage.setItem("xpotato.work-detail", url.pathname + url.search);
    sessionStorage.setItem("xpotato.work-origin", JSON.stringify({address:workLocation(route), position:history.state.workPosition}));
  } catch { /* Browser history still holds the current position. */ }
});
window.addEventListener("pagehide", () => { remember(); header.dismiss(); });
window.addEventListener("pageshow", restore);
history.scrollRestoration = "manual";
function restoreWorkOrigin() {
  try {
    const saved = JSON.parse(sessionStorage.getItem("xpotato.work-origin"));
    if (saved?.address === workLocation(route)) {
      if (!history.state?.workPosition) history.replaceState({workPosition:saved.position}, "");
      sessionStorage.removeItem("xpotato.work-origin");
    }
  } catch { /* Direct links work without session storage. */ }
}
function setSourceStatus(status) {
  sourceStatus = status;
  const message = {loading:"Hub データを確認しています…",
    unavailable:"この端末の Hub データに接続できません。",
    unauthorized:"Hub データの閲覧が許可されていません。",
    error:"Hub データを読み込めませんでした。"}[status] ?? "";
  el("work-source-status").textContent = message;
  el("work-source-status").hidden = status === "ready";
  if (status === "ready") return;
  el("work-count").textContent = "";
  el("work-scope").textContent = "";
  el("work-results").hidden = true;
  el("work-results").replaceChildren();
  el("work-empty").hidden = true;
  search.hidden = true;
  el("filter-toggle").disabled = true;
  header.dismiss();
}
function acceptSnapshot(next) {
  const stale = next?.status === "transient" && lastLocal;
  const notice = el("source-stale");
  const message = stale ? "更新できません。前回のデータを表示中。" : "";
  if (notice.textContent !== message) notice.textContent = message;
  if (stale) return;
  const status = ["ready", "unavailable", "unauthorized"].includes(next?.status) ? next.status : "error";
  lastLocal = status === "ready" && next.source === "local" ? next : undefined;
  const wasReady = sourceStatus === "ready";
  setSourceStatus(status);
  if (status !== "ready") {
    catalog = taskCatalog({});
    projects = [];
    tasks = [];
    frame = next?.frame ?? {now:Date.now(), byTask:new Map()};
    capabilities = {decisions:false, ci:false, history:false};
    return;
  }
  if (wasReady && catalog === next.catalog && frame === next.frame &&
      capabilities === next.capabilities) return;
  const focusKey = doc.activeElement?.dataset?.focusKey;
  const y = win.scrollY;
  catalog = next.catalog;
  projects = next.projects;
  tasks = next.tasks;
  frame = next.frame;
  capabilities = next.capabilities ?? capabilities;
  route = readLocation();
  restoreWorkOrigin();
  render({refresh:!initialRender});
  if (initialRender) restore();
  else if (focusKey) {
    const target = [...doc.querySelectorAll("[data-focus-key]")].find(item => item.dataset.focusKey === focusKey);
    if (target) { target.focus({preventScroll:true}); win.scrollTo(0, y); }
    else heading.focus({preventScroll:true});
  }
  initialRender = false;
}
setSourceStatus("loading");
el("filter-toggle").disabled = true;
let stopWatch;
if (initialSnapshot) acceptSnapshot(initialSnapshot);
else stopWatch = watch(doc, win, uiSource, acceptSnapshot);
return () => { stopWatch?.(); header.dispose(); };
}

if (typeof document !== "undefined") mount(document, window);
