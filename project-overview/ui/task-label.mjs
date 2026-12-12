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
  return esc(title) + (hubId && hubId !== title ? ' <span class="hub-task-id"' + id + '>' + esc(hubId) + '</span>' : "");
}

export function taskLabelHTML(task, catalog) {
  return '<strong class="hub-task-title">' + taskTitleHTML(task, catalog) +
    '</strong><span class="hub-task-scope">' + taskScopeHTML(task, catalog) + '</span>';
}

export function taskLabelText(task, catalog) {
  const {scope, title, hubId, id, project} = taskIdentity(task, catalog);
  return [title, hubId && hubId !== title && "Hub タスク ID " + hubId, id !== hubId && id !== title && "タスク ID " + id,
    scope, isGitHubProject(project) && "GitHub Projects"].filter(Boolean).join("。");
}
