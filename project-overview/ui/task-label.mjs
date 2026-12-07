import {taskIdentity} from "../application/task-scope.mjs";
import {esc, isGitHubProject, projectNameHTML} from "./project-label.mjs";

export function taskScopeHTML(task, catalog) {
  const identity = taskIdentity(task, catalog);
  if (!isGitHubProject(identity.project)) return esc(identity.scope);
  const prefix = identity.scope.slice(0, -identity.projectName.length);
  return esc(prefix) + projectNameHTML(identity.project);
}

export function taskTitleHTML(task, catalog, badgeId) {
  const {title, hubId} = taskIdentity(task, catalog);
  const id = badgeId ? ' id="' + esc(badgeId) + '"' : "";
  return esc(title) + (hubId ? ' <span class="hub-task-id"' + id + '>' + esc(hubId) + '</span>' : "");
}

export function taskLabelHTML(task, catalog) {
  return '<span class="hub-task-scope">' + taskScopeHTML(task, catalog) +
    '</span><strong class="hub-task-title">' + taskTitleHTML(task, catalog) + '</strong>';
}

export function taskLabelText(task, catalog) {
  const {scope, title, hubId, id, project} = taskIdentity(task, catalog);
  return [scope, isGitHubProject(project) && "GitHub Projects", title,
    hubId && "Hub タスク ID " + hubId, id !== hubId && "タスク ID " + id].filter(Boolean).join("。");
}
