import { DEVICE, SIM } from "../simulation/fixtures.mjs";
import { mapLink, mapLocation, mapQuery, readMapRoute } from "./map-route.mjs";
import { demoCatalog } from "./demo-catalog.mjs";
export { mapLocation };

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

export function reviewLocation(route, taskId, project, detail) {
  const query = detail ? new URLSearchParams(mapLink(detail).split("?")[1]) : mapQuery(taskId, project, "overview", "task");
  query.set("repo", route.repositoryId);
  query.set("pr", String(route.prNumber));
  return "./review.html?" + query;
}

/** Resolve bookmarks against the same map observation used to build the link. */
export function reviewEntry(query, tasks, readRecord) {
  const task = tasks.find(item => item.id === query.get("task"));
  const requestedProject = query.get("project");
  const known = new Set(tasks.map(item => item.projectId));
  const included = [...new Set(requestedProject?.split(",").filter(id => known.has(id)))];
  const project = requestedProject === "*" ? "*" : included.join(",");
  const view = query.get("view");
  const current = query.get("f") === "1" ? readMapRoute(query, tasks, [...demoCatalog.projectsById.values()], demoCatalog) : null;
  const legacySource = task && (project === "*" || included.includes(task.projectId)) &&
    (view === "overview" || view === "progress" || view === "relations" ||
      (view === "agents" && query.get("scope") === "task")) ? task : null;
  const source = current ? (current.mode === "task" ? task : null) : legacySource;
  const back = source ? (current ? mapLink(current) : mapLocation(source.id, project, "overview", "task")) : "./index.html";
  const route = source && reviewRoute(source, readRecord(source));
  const matches = route && query.get("repo") === route.repositoryId && query.get("pr") === String(route.prNumber);
  const sample = query.get("sample");
  // An example requires an explicit sample link. Never substitute another PR.
  const example = sample === "sim" && !query.has("repo") && !query.has("pr");
  const fixture = example ? "sim" : (matches && !sample ? route.fixture : null);
  const sampleQuery = source ? new URLSearchParams(back.split("?")[1]) : new URLSearchParams();
  sampleQuery.set("sample", "sim");
  return {source, back, route: matches ? route : null, example,
    target: fixture ? reviewFixtures[fixture] : null, sampleHref: "./review.html?" + sampleQuery};
}
