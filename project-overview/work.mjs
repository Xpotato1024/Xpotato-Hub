import {projects} from "./demo.mjs";
import {projectIds} from "./application/project-selection.mjs";
import {readWorkRoute, readWorkRows, workLocation, workViews} from "./application/work.mjs";
import {mountHubHeader} from "./ui/project-filter.mjs";
import {esc, projectNameHTML} from "./ui/project-label.mjs";

const doc = document;
const el = id => doc.getElementById(id);
const heading = el("work-title");
const search = el("work-search");
const query = el("work-query");
const drawerLinks = doc.querySelectorAll("[data-work-view]");
const readLocation = () => readWorkRoute(new URLSearchParams(location.search));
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

function projectRow({project, count, href}) {
  const row = element("li", "", "work-card");
  const anchor = link("", href, "work-project-link");
  const title = element("h2", "");
  title.innerHTML = projectNameHTML(project);
  anchor.append(title, element("span", `タスク ${count}件`, "work-meta"));
  row.append(anchor);
  return row;
}

function taskRow(task) {
  const {title, project, repositoryName, code, decision, detailHref, reviewHref} = task;
  const attention = route.view === "attention";
  const row = element("li", "", "work-card work-task");
  if (attention) row.append(element("p", "判断待ち", "work-decision-label"));
  const titleNode = element("h2", attention ? decision.question : "");
  if (!attention) titleNode.append(link(title, detailHref, "work-task-link"));
  row.append(titleNode);
  if (decision) row.append(element("p", decision.nextAction));
  const identity = [projectNameHTML(project), esc(repositoryName), esc(code), attention && esc(title)].filter(Boolean);
  const meta = element("p", "", "work-meta");
  meta.innerHTML = identity.join(" / ");
  row.append(meta);
  if (attention) {
    const action = link(reviewHref ? "模擬レビューを開く" : "タスク詳細を開く", reviewHref ?? detailHref, "work-action");
    action.setAttribute("aria-label", `${action.textContent}（${project?.name ?? "プロジェクト不明"} ${code} ${title}）`);
    row.append(action);
  }
  return row;
}

function render() {
  const {view, project} = route;
  const title = workViews[view];
  const rows = readWorkRows(route);
  const ids = projectIds(project, projects);
  const scope = projects.filter(({id}) => ids.includes(id)).map(({name}) => name);
  const countLabel = {attention: "判断待ち", projects: "プロジェクト", search: "検索結果"};
  const emptyMessage = {attention: "人の判断を待つ項目はありません。", projects: "表示するプロジェクトがありません。", search: "条件に一致するタスクがありません。"};

  doc.title = `${title} · Xpotato Hub`;
  heading.textContent = title;
  search.hidden = view !== "search";
  query.value = route.query;
  header.setProjects(projects, project);
  for (const anchor of drawerLinks) {
    const destination = anchor.dataset.workView;
    anchor.href = workLocation({...route, view: destination});
    if (destination === view) anchor.setAttribute("aria-current", "page");
    else anchor.removeAttribute("aria-current");
  }

  el("work-count").textContent = `${countLabel[view]} ${rows.length}件`;
  el("work-scope").textContent = project === "*" ? "すべてのプロジェクト" : scope.join("、") || "プロジェクト未選択";
  el("work-results").replaceChildren(...rows.map(view === "projects" ? projectRow : taskRow));
  el("work-results").hidden = !rows.length;
  el("work-empty").hidden = !!rows.length;
  el("work-empty-message").textContent = emptyMessage[view];
  el("work-reset").hidden = project === "*" && !route.query;
}

function focusHeading() {
  window.scrollTo(0, 0);
  heading.focus({preventScroll: true});
}

function go(destination) {
  const href = workLocation(destination);
  if (href !== workLocation(route)) history.pushState(null, "", href);
  route = readLocation();
  render();
}

const header = mountHubHeader(doc, {apply(project) {
  go({...route, project, query: query.value.trim()});
}});

for (const anchor of drawerLinks) {
  anchor.addEventListener("click", event => {
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    header.dismiss();
    go({...route, view: anchor.dataset.workView});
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
  go({...route, project: "*", query: ""});
  if (route.view === "search") query.focus();
  else focusHeading();
});
window.addEventListener("popstate", () => {
  const previous = route.view;
  const focusInResults = el("work-results").contains(doc.activeElement) || doc.activeElement === el("work-reset");
  header.dismiss();
  route = readLocation();
  render();
  if (previous !== route.view || focusInResults) focusHeading();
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

render();
void checkManagement();
