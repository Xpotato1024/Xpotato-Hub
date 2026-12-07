import {taskCatalog} from "./task-scope.mjs";
import {prepareFrame} from "./progress.mjs";

const emptyProjects = Object.freeze([]);
const emptyTasks = Object.freeze([]);
const emptyCatalog = taskCatalog({});
const unavailableCapabilities = Object.freeze({decisions:false, ci:false, history:false, runs:false});
const ledgerStatuses = new Set(["作業中", "本人待ち", "判断待ち", "準備済", "未確認", "保留", "稼働中", "完了"]);
const ownKeys = (value, expected) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const text = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;

function empty(status, win) {
  const now = win.Date.now();
  return {status, catalog:emptyCatalog, projects:emptyProjects, tasks:emptyTasks,
    frame:prepareFrame({now, state:{now}}, emptyTasks), capabilities:unavailableCapabilities};
}

function localCatalog(value) {
  if (!ownKeys(value, ["projects", "tasks"]) || !Array.isArray(value.projects) || !Array.isArray(value.tasks)) {
    throw new TypeError("Invalid local catalog");
  }
  const projects = value.projects.map(project => {
    if (!ownKeys(project, ["id", "name", "origin"]) ||
        !/^hub-project-[a-f0-9]{64}$/.test(project.id) || !text(project.name, 2000) ||
        !ownKeys(project.origin, ["kind"]) || project.origin.kind !== "hub") {
      throw new TypeError("Invalid local project");
    }
    return {id:project.id, name:project.name, origin:{kind:"hub"}};
  });
  const projectIds = new Set(projects.map(project => project.id));
  if (projectIds.size !== projects.length) throw new TypeError("Duplicate local project");
  const tasks = value.tasks.map(task => {
    if (!ownKeys(task, ["id", "title", "projectId", "hubTaskId", "ledgerStatus"]) ||
        !/^[a-z0-9][a-z0-9-]{1,79}$/.test(task.id) || task.hubTaskId !== task.id ||
        !text(task.title, 2000) || !projectIds.has(task.projectId) || !ledgerStatuses.has(task.ledgerStatus)) {
      throw new TypeError("Invalid local task");
    }
    return {id:task.id, title:task.title, projectId:task.projectId, code:task.id, edgesKnown:false,
      hubTaskId:task.id, ledgerStatus:task.ledgerStatus};
  });
  if (new Set(tasks.map(task => task.id)).size !== tasks.length) throw new TypeError("Duplicate local task");
  return {projects, tasks};
}

/** Read only the source selected by the ordinary page's same-origin server. */
export function createUiSource(win) {
  let fixture;
  let local;
  let localSignature;
  return {
    async read() {
      if (!/^https?:$/.test(win.location.protocol)) return empty("unavailable", win);
      try {
        const url = new URL("./ui-source.json", win.location.href);
        if (url.origin !== win.location.origin) return empty("error", win);
        const response = await win.fetch(url.href, {cache:"no-store", credentials:"same-origin", redirect:"error"});
        if (response.status === 404) return empty("unavailable", win);
        if (!response.ok) return empty("error", win);
        const body = await response.json();
        if (body?.version !== 1) return empty("error", win);
        if (body.source === "unavailable" && ownKeys(body, ["version", "source"])) {
          return empty("unavailable", win);
        }
        if (body.source === "fixture" && ownKeys(body, ["version", "source"])) {
          fixture ??= import("../adapters/ui-fixture.mjs").then(module => module.createFixtureSource(win));
          return (await fixture).read();
        }
        if (body.source !== "local" || !ownKeys(body, ["version", "source", "catalog"])) {
          return empty("error", win);
        }
        const signature = JSON.stringify(body.catalog);
        if (local && signature === localSignature) return local;
        const {projects, tasks} = localCatalog(body.catalog);
        const catalog = taskCatalog({projects, tasks});
        const now = win.Date.now();
        const frame = prepareFrame({now, state:{now}}, tasks);
        local = {status:"ready", catalog, projects, tasks, frame,
          capabilities:unavailableCapabilities};
        localSignature = signature;
        return local;
      } catch {
        return empty("error", win);
      }
    },
  };
}

/** Coalesce ticks while a read is pending and discard results from a hidden page. */
export function watchUiSource(doc, win, source, callback) {
  let disposed = false;
  let suspended = false;
  let pending = false;
  let reading = false;
  let epoch = 0;
  const visible = () => !suspended && doc.visibilityState !== "hidden" && !doc.hidden;
  async function drain() {
    if (reading || disposed) return;
    reading = true;
    try {
      while (pending && !disposed && visible()) {
        pending = false;
        const started = epoch;
        const result = await source.read();
        if (!disposed && visible() && started === epoch) callback(result);
      }
    } finally {
      reading = false;
    }
  }
  const refresh = () => {
    if (disposed || !visible()) return;
    pending = true;
    void drain();
  };
  const visibilityChanged = () => {
    epoch++;
    if (visible()) refresh();
  };
  const pageHidden = () => { suspended = true; epoch++; };
  const pageShown = () => {
    if (!suspended) return;
    suspended = false;
    epoch++;
    refresh();
  };
  doc.addEventListener("visibilitychange", visibilityChanged);
  win.addEventListener("pagehide", pageHidden);
  win.addEventListener("pageshow", pageShown);
  const timer = win.setInterval(refresh, 5000);
  refresh();
  return () => {
    disposed = true;
    epoch++;
    pending = false;
    win.clearInterval(timer);
    doc.removeEventListener("visibilitychange", visibilityChanged);
    win.removeEventListener("pagehide", pageHidden);
    win.removeEventListener("pageshow", pageShown);
  };
}
