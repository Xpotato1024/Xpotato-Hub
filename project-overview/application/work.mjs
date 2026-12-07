import {demoFrame, projects, tasks} from "../demo.mjs";
import {legacyProject, mapLink, mapLocation} from "./map-route.mjs";
import {projectIds, projectValue} from "./project-selection.mjs";
import {reviewLocation, reviewRoute} from "./review-route.mjs";
import {demoCatalog} from "./demo-catalog.mjs";
import {commonFilters, filteredTasks, legacyFilters, readFilters, writeFilters} from "./filters.mjs";
import {prepareFrame} from "./progress.mjs";
import {matches, NONE, projectFilterId, taskIdentity, taskScope, UNKNOWN} from "./task-scope.mjs";

export const workViews = Object.freeze({
  attention: "あなたの対応", projects: "プロジェクト一覧", search: "全タスク検索",
});

const frame = prepareFrame(demoFrame(0), tasks);
const normalize = text => text.normalize("NFKC").toLowerCase();
export const workFrame = frame;

export function readWorkRoute(query) {
  const requested = query.get("view");
  const view = Object.hasOwn(workViews, requested) ? requested : "attention";
  const filters = query.get("f") === "1" ? readFilters(query) : undefined;
  const project = filters ? legacyProject(filters, projects)
    : projectValue(projectIds(query.get("project") ?? "*", projects), projects);
  return {view, project, ...(filters && {filters}), query: view === "search" ? query.get("q")?.slice(0, 120).trim() ?? "" : ""};
}

export function workLocation({view, project, query, filters}) {
  const params = new URLSearchParams({view});
  if (filters) writeFilters(params, filters);
  else if (project !== "*") params.set("project", project);
  if (view === "search" && query) params.set("q", query);
  return "./work.html?" + params;
}

export function workFilters(route) {
  return route.filters ?? legacyFilters(route.project, projects);
}

export function workReturn(address) {
  if (!address?.startsWith("./work.html?") || address.includes("#")) return null;
  const query = new URLSearchParams(address.slice("./work.html?".length));
  if (!Object.hasOwn(workViews, query.get("view"))) return null;
  return workLocation(readWorkRoute(query));
}

export function readWorkRows(route, catalog = demoCatalog, sourceTasks = tasks) {
  const {view, query} = route;
  const filters = workFilters(route);
  const scoped = filteredTasks(sourceTasks, catalog, frame, view, filters);
  const common = commonFilters(filters);
  if (view === "projects") {
    const rows = [...catalog.projectsById.values()].flatMap(project => {
      const id = projectFilterId(project);
      const count = scoped.filter(task => taskScope(task, catalog).project.value === id).length;
      if (!matches(filters.project, id) || ((filters.owner || filters.repository) && count === 0)) return [];
      const href = route.filters ? mapLink({view:"overview", mode:"branch", filters:{...common, project:[id]}})
        : mapLocation(null, project.id, "overview", "branch");
      return [{project, count, href}];
    });
    for (const [id, label] of [[NONE, "プロジェクト未所属"], [UNKNOWN, "プロジェクト不明"]]) {
      const count = scoped.filter(task => taskScope(task, catalog).project.value === id).length;
      if (count) rows.push({label, count, href:workLocation({view:"search", filters:{...common, project:[id]}})});
    }
    return rows;
  }
  const terms = normalize(query).split(/\s+/u).filter(Boolean);
  return scoped.flatMap(task => {
    const decision = catalog.decisions.get(task.id);
    const identity = taskIdentity(task, catalog);
    const searchable = [identity.title, identity.id, identity.hubId, task.code, identity.repoName, identity.projectName,
      decision?.question, decision?.nextAction];
    if (!terms.every(term => searchable.some(value => value && normalize(value).includes(term)))) return [];
    const review = reviewRoute(task, decision?.review);
    const detail = {task:task.id, view:"overview", mode:"task", filters:common, fromWork:workLocation(route)};
    return [{...task, project:identity.project, decision,
      detailHref:route.filters ? mapLink(detail) : mapLocation(task.id, task.projectId, "overview", "task"),
      reviewHref:review?.fixture ? reviewLocation(review, task.id, task.projectId, route.filters ? detail : undefined) : null}];
  });
}
