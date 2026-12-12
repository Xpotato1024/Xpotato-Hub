import {projectIds, projectValue} from "./project-selection.mjs";
import {readFilters, writeFilters} from "./filters.mjs";
import {matchesScope, projectFilterId} from "./task-scope.mjs";

export function legacyProject(filters, projects) {
  if (!filters.project) return "*";
  return projects.filter(project => filters.project.includes(projectFilterId(project)))
    .map(project => project.id).join(",");
}

export const pageNames = Object.freeze({
  overview: "概要（分岐図）", progress: "進捗", history: "PR・CI",
});

export function mapQuery(task, project, view, mode) {
  const query = new URLSearchParams({project, view});
  if (task) query.set("task", task);
  if (view === "overview") query.set("mode", mode === "task" ? "task" : "branch");
  return query;
}

export function mapLocation(task, project, view, mode) {
  return "./index.html?" + mapQuery(task, project, view, mode);
}

export function mapLink(route) {
  if (!route.filters) return mapLocation(route.unavailableTask ?? route.task, route.project, route.view,
    route.unavailableTask ? "task" : route.mode);
  const query = writeFilters(new URLSearchParams({view:route.view}), route.filters);
  if (route.unavailableTask || route.task) query.set("task", route.unavailableTask ?? route.task);
  if (route.view === "overview") query.set("mode", route.mode === "task" || route.unavailableTask ? "task" : "branch");
  if (route.fromWork) query.set("fromWork", route.fromWork);
  return "./index.html?" + query;
}

// Project-only bookmarks are valid. A task from a different project cannot
// silently change a deliberately chosen project or become its filter.
export function readMapRoute(query, tasks, projects, catalog) {
  const requested = tasks.find(task => task.id === query.get("task"));
  if (query.get("f") === "1" && catalog) {
    const filters = readFilters(query);
    const view = Object.hasOwn(pageNames, query.get("view")) ? query.get("view") : "overview";
    const scoped = tasks.filter(task => matchesScope(task, catalog, filters));
    const detail = view === "overview" && query.get("mode") === "task";
    const selected = scoped.includes(requested) ? requested : scoped[0];
    const route = {filters, view, task:selected?.id, project:legacyProject(filters, projects),
      mode:detail && requested === selected && requested ? "task" : view === "overview" ? "branch" : "list"};
    if (detail && route.mode !== "task") route.unavailableTask = query.get("task") || "未指定";
    if (route.mode === "task" && query.has("fromWork")) route.fromWork = query.get("fromWork");
    return route;
  }
  const name = query.get("view");
  const mode = query.get("mode");
  const legacyTask = name === "relations" || (name === "progress" && query.get("scope") === "task");
  const taskPage = legacyTask || (name === "overview" && mode === "task");
  const project = query.get("project");
  const ids = projectIds(project, projects);
  const detailScope = taskPage && project !== null;
  const explicit = detailScope || project === "" || project === "*" || project?.includes(",") || ids.length;
  const projectId = detailScope ? project : explicit ? projectValue(ids, projects) : requested?.projectId ?? "hub";
  const selectedIds = explicit ? ids : [projectId];
  const scoped = task => selectedIds.includes(task.projectId);
  const selected = requested && scoped(requested) ? requested : tasks.find(scoped);
  let view = Object.hasOwn(pageNames, name) ? name : "overview";
  if (taskPage || (name === "progress" && mode === "branch")) view = "overview";
  if (!name && mode === "list") view = "progress";
  // The old picker defaulted to the first scoped task if the field was absent.
  const detail = taskPage && selected &&
    (selected === requested || (legacyTask && !query.has("task")));
  const route = {project:projectId, task:selected?.id, view, mode:detail ? "task" : view === "overview" ? "branch" : "list"};
  if (taskPage && !detail && query.has("task")) route.unavailableTask = query.get("task") || "未指定";
  return route;
}
