export const pageNames = Object.freeze({
  overview: "概要", progress: "進捗一覧", agents: "エージェント", relations: "依存関係", history: "履歴",
});

export function hasTaskFilter(view) {
  return view === "progress" || view === "agents";
}

export function mapQuery(task, project, view, mode, scope) {
  const query = new URLSearchParams({project, view});
  if (task) query.set("task", task);
  if (view === "overview" || mode === "branch") query.set("mode", "branch");
  if (hasTaskFilter(view) && scope === "task") query.set("scope", "task");
  return query;
}

export function mapLocation(task, project, view, mode, scope) {
  return "./index.html?" + mapQuery(task, project, view, mode, scope);
}

// Project-only bookmarks are valid. A task from a different project cannot
// silently change a deliberately chosen project or become its filter.
export function readMapRoute(query, tasks, projects) {
  const requested = tasks.find(task => task.id === query.get("task"));
  const project = query.get("project");
  const projectId = project === "*" || projects.some(item => item.id === project)
    ? project : requested?.projectId ?? "hub";
  const scoped = task => projectId === "*" || task.projectId === projectId;
  const selected = requested && scoped(requested) ? requested : tasks.find(scoped);
  const name = query.get("view");
  const branch = query.get("mode") === "branch";
  // Earlier releases called the map "progress / branch".
  let view = Object.hasOwn(pageNames, name) ? name : "overview";
  if (view === "progress" && branch) view = "overview";
  if (!name && query.get("mode") === "list") view = "progress";
  const mode = view === "overview" || (view !== "progress" && branch) ? "branch" : "list";
  const scope = hasTaskFilter(view) && query.get("scope") === "task" ? "task" : "project";
  return {project: projectId, task: selected?.id, view, mode, scope};
}
