import { DEVICE, SIM } from "../simulation/fixtures.mjs";

const reviewFixtures = {sim: SIM, device: DEVICE};

/** The map and the review session share only this public PR identity. */
export function reviewRoute(task, record) {
  if (!task?.repositoryId || task.repositoryId !== record?.repositoryId ||
      typeof record.pr !== "string" || !/^#[1-9]\d*$/.test(record.pr)) return null;
  const prNumber = Number(record.pr.slice(1));
  if (!Number.isSafeInteger(prNumber)) return null;
  const repositoryId = task.repositoryId;
  const fixture = Object.keys(reviewFixtures).find(key =>
    reviewFixtures[key].repositoryId === repositoryId && reviewFixtures[key].prNumber === prNumber);
  return {repositoryId, prNumber, fixture: fixture ?? null};
}

function mapQuery(taskId, project, view, mode) {
  const query = new URLSearchParams({project, task: taskId, view});
  if (mode === "branch") query.set("mode", mode);
  return query;
}

export function mapLocation(taskId, project, view, mode) {
  return "./index.html?" + mapQuery(taskId, project, view, mode);
}

export function reviewLocation(route, taskId, project, view, mode) {
  const query = mapQuery(taskId, project, view, mode);
  query.set("repo", route.repositoryId);
  query.set("pr", String(route.prNumber));
  return "./review.html?" + query;
}

/** Resolve bookmarks against the same map observation used to build the link. */
export function reviewEntry(query, tasks, readRecord) {
  const task = tasks.find(item => item.id === query.get("task"));
  const project = query.get("project");
  const view = query.get("view");
  const source = task && (project === "*" || task.projectId === project) &&
    (view === "progress" || view === "relations") ? task : null;
  const mode = query.get("mode");
  const back = source ? mapLocation(source.id, project, view, mode) : "./index.html";
  const route = source && reviewRoute(source, readRecord(source));
  const matches = route && query.get("repo") === route.repositoryId && query.get("pr") === String(route.prNumber);
  const sample = query.get("sample");
  // An example requires an explicit sample link. Never substitute another PR.
  const example = sample === "sim" && !query.has("repo") && !query.has("pr");
  const fixture = example ? "sim" : (matches && !sample ? route.fixture : null);
  const sampleQuery = source ? mapQuery(source.id, project, view, mode) : new URLSearchParams();
  sampleQuery.set("sample", "sim");
  return {source, back, route: matches ? route : null, example,
    target: fixture ? reviewFixtures[fixture] : null, sampleHref: "./review.html?" + sampleQuery};
}
