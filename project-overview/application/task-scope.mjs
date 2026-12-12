import {indexProjects, projectKey} from "../domain/project-origin.mjs";

export const UNKNOWN = "~unknown";
export const NONE = "~none";
export const scopeFields = ["owner", "repository", "project"];

// The prefix is reserved for relationship states, even if a source uses it in an ID.
export function filterId(id) {
  if (typeof id === "number") return "~number:" + id;
  const value = String(id);
  return value.startsWith("~") ? "~id:" + value : value;
}

export const projectFilterId = project => projectKey(project) ?? "catalog:" + encodeURIComponent(project.id);
const index = rows => new Map(rows.map(row => [row.id, row]));
export function taskCatalog({owners = [], repositories = [], projects = [], tasks = [], edges = [], decisions = new Map()}) {
  return {owners:index(owners), repos:index(repositories), projectsById:indexProjects(projects),
    byId:index(tasks), edges, decisions};
}

function relationship(id, absent, records) {
  const record = records?.get(id);
  if (record) return {record, value:filterId(record.id)};
  return {record:null, value:id === null && absent === true ? NONE : UNKNOWN};
}

export const ownerName = owner => owner?.name || "所有者不明";
export function repositoryName(repository, catalog) {
  return repository ? ownerName(catalog?.owners?.get(repository.ownerId)) + " / " + repository.name : "リポジトリ不明";
}

export function taskScope(task, catalog) {
  const repository = relationship(task.repositoryId, task.repositoryAbsent, catalog?.repos);
  const project = relationship(task.projectId, task.projectAbsent, catalog?.projectsById);
  if (project.record) project.value = projectFilterId(project.record);
  const owner = repository.value === NONE
    ? {record:null, value:null}
    : relationship(repository.record?.ownerId, false, catalog?.owners);
  const displayOwner = project.record ? catalog?.owners?.get(project.record.ownerId) : owner.record;
  return {owner, repository, project, displayOwner};
}

export function taskIdentity(task, catalog) {
  const {owner, repository, project, displayOwner} = taskScope(task, catalog);
  const projectName = project.record?.name ?? (project.value === NONE ? "プロジェクト未所属" : "プロジェクト不明");
  const repoName = repository.record ? repositoryName(repository.record, catalog)
    : repository.value === NONE ? "リポジトリなし" : "リポジトリ不明";
  const scope = project.value === NONE
    ? (repository.record ? repoName : (repository.value === NONE ? "所有者対象外" : ownerName(owner.record)) + " / " + repoName)
    : (displayOwner?.name ? ownerName(displayOwner) + " / " : "") + projectName;
  return {scope, project:project.record, projectName, repoName, repository:repository.record, title:task.title || "タイトル不明",
    hubId:typeof task.hubTaskId === "string" && task.hubTaskId.trim() ? task.hubTaskId.trim() : null, id:task.id};
}

export const matches = (values, value) => values === undefined || values.includes(value);
export function matchesScope(task, catalog, filters) {
  const scope = taskScope(task, catalog);
  return scopeFields.every(field => matches(filters[field], scope[field].value));
}
