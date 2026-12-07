import {projectIds, projectValue} from "./project-selection.mjs";

export const pageNames = Object.freeze({
  overview: "概要", progress: "進捗一覧", agents: "エージェント", history: "PR・CI",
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

// Project-only bookmarks are valid. A task from a different project cannot
// silently change a deliberately chosen project or become its filter.
export function readMapRoute(query, tasks, projects) {
  const requested = tasks.find(task => task.id === query.get("task"));
  const project = query.get("project");
  const ids = projectIds(project, projects);
  const explicit = project === "" || project === "*" || project?.includes(",") || ids.length;
  const projectId = explicit ? projectValue(ids, projects) : requested?.projectId ?? "hub";
  const selectedIds = explicit ? ids : [projectId];
  const scoped = task => selectedIds.includes(task.projectId);
  const selected = requested && scoped(requested) ? requested : tasks.find(scoped);
  const name = query.get("view");
  const mode = query.get("mode");
  const legacyTask = name === "relations" ||
    ((name === "agents" || name === "progress") && query.get("scope") === "task");
  const taskPage = legacyTask || (name === "overview" && mode === "task");
  let view = Object.hasOwn(pageNames, name) ? name : "overview";
  if (taskPage || (name === "progress" && mode === "branch")) view = "overview";
  if (!name && mode === "list") view = "progress";
  // The old picker defaulted to the first scoped task if the field was absent.
  const detail = taskPage && selected &&
    (selected === requested || (legacyTask && !query.has("task")));
  return {project:projectId, task:selected?.id, view, mode:detail ? "task" : view === "overview" ? "branch" : "list"};
}
