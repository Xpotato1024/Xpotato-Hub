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

export function mapLocation(taskId, project, view) {
  return "./index.html?" + new URLSearchParams({project, task: taskId, view});
}

export function reviewLocation(route, taskId, project, view) {
  return "./review.html?" + new URLSearchParams({
    repo: route.repositoryId, pr: String(route.prNumber), project, task: taskId, view,
  });
}

/** Resolve bookmarks against the same map observation used to build the link. */
export function reviewEntry(query, tasks, readRecord) {
  const task = tasks.find(item => item.id === query.get("task"));
  const project = query.get("project");
  const view = query.get("view");
  const source = task && (project === "*" || task.projectId === project) &&
    (view === "progress" || view === "relations") ? task : null;
  const back = source ? mapLocation(source.id, project, view) : "./index.html";
  const route = source && reviewRoute(source, readRecord(source));
  const matches = route && query.get("repo") === route.repositoryId && query.get("pr") === String(route.prNumber);
  const sample = query.get("sample");
  // An example requires an explicit sample link. Never substitute another PR.
  const example = sample === "sim" && !query.has("repo") && !query.has("pr");
  const fixture = example ? "sim" : (matches && !sample ? route.fixture : null);
  const sampleQuery = new URLSearchParams({sample: "sim"});
  if (source) for (const field of ["project", "view", "task"]) sampleQuery.set(field, query.get(field));
  return {source, back, route: matches ? route : null, example,
    target: fixture ? reviewFixtures[fixture] : null, sampleHref: "./review.html?" + sampleQuery};
}
