import {demoCatalog} from "./application/demo-catalog.mjs";
import {readWorkRoute, readWorkRows, workFilters, workFrame, workLocation, workViews} from "./application/work.mjs";
import {mountHubHeader} from "./ui/project-filter.mjs";
import {esc, projectNameHTML} from "./ui/project-label.mjs";
import {taskScopeHTML, taskTitleHTML} from "./ui/task-label.mjs";
import {filterGroups, filterSummary, commonFilters, hasEmptySelection} from "./application/filters.mjs";
import {mapLink} from "./application/map-route.mjs";
import {ownerName} from "./application/task-scope.mjs";

const doc = document;
const el = id => doc.getElementById(id);
const heading = el("work-title");
const search = el("work-search");
const query = el("work-query");
const drawerLinks = doc.querySelectorAll("[data-work-view]");
const readLocation = () => {
  const route = readWorkRoute(new URLSearchParams(location.search));
  return {...route, filters:workFilters(route)};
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
  title.innerHTML = project ? esc(ownerName(demoCatalog.owners.get(project.ownerId))) + " / " + projectNameHTML(project) : esc(label);
  anchor.dataset.focusKey = "project:" + (project?.id ?? label);
  anchor.append(title, element("span", `タスク ${count} 件`, "work-meta"));
  row.append(anchor);
  return row;
}

function taskRow(task) {
  const {decision, detailHref, reviewHref} = task;
  const row = element("li", "", "work-card work-task");
  row.dataset.task = task.id;
  const scope = element("p", "", "hub-task-scope");
  scope.innerHTML = taskScopeHTML(task, demoCatalog);
  const heading = element("h2", "");
  const title = link("", detailHref, "work-task-link hub-task-title");
  title.innerHTML = taskTitleHTML(task, demoCatalog);
  title.dataset.focusKey = "work-task:" + task.id;
  heading.append(title);
  row.append(scope, heading);
  if (decision) {
    if (route.view === "attention") {
      row.append(element("p", decision.status === "pending" ? "判断待ち" : "処理済み", "work-decision-label"));
    }
    row.append(element("p", decision.question), element("p", decision.nextAction));
  }
  if (route.view === "attention" && reviewHref) {
    const review = link("模擬レビューを開く", reviewHref, "work-action");
    review.dataset.focusKey = "work-review:" + task.id;
    row.append(review);
  }
  return row;
}

function render() {
  const {view, filters} = route;
  const title = workViews[view];
  const rows = readWorkRows(route);
  const groups = filterGroups(demoCatalog, workFrame, view);
  const countLabel = {attention: "判断事項", projects: "プロジェクト", search: "タスク"};
  const emptyMessage = {attention: "人の判断を待つ項目はありません。", projects: "表示するプロジェクトがありません。", search: "条件に一致するタスクがありません。"};

  doc.title = `${title} · Xpotato Hub`;
  heading.textContent = title;
  search.hidden = view !== "search";
  query.value = route.query;
  header.setFilters(groups, filters);
  const map = mapLink({view:"overview", mode:"branch", filters:commonFilters(filters)});
  for (const anchor of doc.querySelectorAll(".hub-logo, [data-map-link]")) anchor.href = map;
  for (const anchor of drawerLinks) {
    const destination = anchor.dataset.workView;
    anchor.href = workLocation({view:destination, filters:commonFilters(filters)});
    if (destination === view) anchor.setAttribute("aria-current", "page");
    else anchor.removeAttribute("aria-current");
  }

  const count = view === "projects" ? rows.filter(row => row.project).length : rows.length;
  el("work-count").textContent = `${countLabel[view]} ${count} 件`;
  el("work-scope").textContent = filterSummary(groups, filters);
  el("work-results").replaceChildren(...rows.map(view === "projects" ? projectRow : taskRow));
  el("work-results").hidden = !rows.length;
  el("work-empty").hidden = !!rows.length;
  el("work-empty-message").textContent = hasEmptySelection(groups, filters) ? "選択なしの条件があるため、結果は 0 件です。" : emptyMessage[view];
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
  const href = workLocation(destination);
  if (href !== workLocation(route)) { remember(); history.pushState(null, "", href); }
  route = readLocation();
  render();
}

const header = mountHubHeader(doc, {apply(filters) {
  go({...route, filters});
}});

for (const anchor of drawerLinks) {
  anchor.addEventListener("click", event => {
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    header.dismiss();
    go({view:anchor.dataset.workView, filters:commonFilters(route.filters)});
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
  render();
  if (!restore() && (previous !== route.view || focusInResults)) focusHeading();
});

async function checkManagement() {
  if (location.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(location.hostname) ||
      !location.pathname.startsWith("/project/")) return;
  const management = el("settings-management");
  try {
    const response = await fetch(management.href, {method: "HEAD", redirect: "error", signal: header.signal});
    if (!response.ok || !response.headers.get("content-type")?.startsWith("text/html")) return;
    management.hidden = false;
    el("settings-management-unavailable").hidden = true;
  } catch {
    // The unavailable label also covers a failed probe.
  }
}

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
try {
  const saved = JSON.parse(sessionStorage.getItem("xpotato.work-origin"));
  if (saved?.address === workLocation(route)) {
    if (!history.state?.workPosition) history.replaceState({workPosition:saved.position}, "");
    sessionStorage.removeItem("xpotato.work-origin");
  }
} catch { /* Direct links work without session storage. */ }
history.replaceState(history.state, "", workLocation(route));
render();
void checkManagement();
