import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { demoFrame, edges, projects, repositories, tasks } from "./demo.mjs";
import { actions, activity, review } from "./model.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 4173;
const TICK_MS = 5_000;
const DEMO_LABEL = "合成データの読み取り専用デモ";

const ASSETS = new Map([
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.mjs", ["app.mjs", "text/javascript; charset=utf-8"]],
  ["/views.mjs", ["views.mjs", "text/javascript; charset=utf-8"]],
  ["/demo.mjs", ["demo.mjs", "text/javascript; charset=utf-8"]],
  ["/model.mjs", ["model.mjs", "text/javascript; charset=utf-8"]],
  ["/layout-check.html", ["layout-check.html", "text/html; charset=utf-8"]],
  ["/layout-check.mjs", ["layout-check.mjs", "text/javascript; charset=utf-8"]],
]);

const ACTIVITY_KINDS = new Set(["active", "waiting", "stale", "unknown"]);
const PLAN_STATUSES = new Set(["planned", "waiting"]);
const RUN_FRESHNESSES = new Set(["fresh", "disconnected", "expired", "awaiting-heartbeat"]);
const RUNNER_LABELS = new Set(["LLM-01", "WS-01", "クラウド"]);
const ACTION_STATUSES = new Set(["running", "queued", "success", "failure", "cancelled", "unknown"]);
const ENTITY_FIELDS = {
  project: ["id", "name"],
  repository: ["id", "projectId", "name"],
  task: ["id", "projectId", "repositoryId", "code", "title", "edgesKnown"],
};

function safeId(value) {
  if (typeof value === "string" && value.length > 0 && value.length <= 128) return value;
  if (Number.isSafeInteger(value)) return value;
  return null;
}

function safeText(value) {
  return typeof value === "string" && value.length <= 500 ? value : null;
}

function safeTimestamp(value) {
  return Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15 ? value : null;
}

function pickEntity(entity, type) {
  const fields = ENTITY_FIELDS[type];
  const result = {};
  for (const field of fields) {
    const value = entity?.[field];
    if (field === "id" || field === "projectId" || field === "repositoryId") {
      result[field] = safeId(value);
    } else if (field === "edgesKnown") {
      result[field] = value === true;
    } else {
      result[field] = safeText(value);
    }
  }
  return result;
}

function projectActivity(current) {
  const plan = current?.plan;
  const projectedPlan = plan && PLAN_STATUSES.has(plan.status) ? {
    status: plan.status,
    phase: safeText(plan.phase),
    observedAt: safeTimestamp(plan.observedAt),
  } : null;
  const runs = Array.isArray(current?.runs) ? current.runs.slice(0, 100).flatMap((run) => {
    if (!run || !safeId(run.runId) || !RUN_FRESHNESSES.has(run.freshness)) return [];
    const observedAt = safeTimestamp(run.observedAt);
    if (observedAt === null) return [];
    return [{
      runId: safeId(run.runId),
      phase: safeText(run.phase),
      runner: RUNNER_LABELS.has(run.runner) ? run.runner : null,
      freshness: run.freshness,
      observedAt,
    }];
  }) : [];

  return {
    kind: ACTIVITY_KINDS.has(current?.kind) ? current.kind : "unknown",
    plan: projectedPlan,
    runs,
  };
}

function projectSnapshot(elapsedSeconds) {
  const frame = demoFrame(elapsedSeconds);
  const now = safeTimestamp(frame?.now);
  if (now === null) throw new TypeError("Demo frame must provide an epoch-millisecond now value.");

  const projectRows = projects.map((project) => pickEntity(project, "project"));
  const repositoryRows = repositories.map((repository) => pickEntity(repository, "repository"));
  const taskRows = tasks.map((task) => {
    const entity = pickEntity(task, "task");
    const current = activity(frame.state, task, now) ?? {};
    const record = review(frame.state, task);
    const action = actions(frame.state, task);

    return {
      ...entity,
      activity: projectActivity(current),
      review: record && typeof record === "object" ? {
        repositoryId: safeId(record.repositoryId),
        pr: safeText(record.pr),
        ciStatus: safeText(record.ciStatus),
        ci: safeText(record.ci),
        observedAt: safeTimestamp(record.observedAt),
      } : null,
      actions: action && typeof action === "object" && ACTION_STATUSES.has(action.status) ? {
        repositoryId: safeId(action.repositoryId),
        status: action.status,
        observedAt: safeTimestamp(action.observedAt),
        pr: safeText(action.pr),
      } : null,
    };
  });

  const edgeRows = edges.map((edge) => ({
    id: safeId(edge.id),
    from: safeId(edge.from),
    to: safeId(edge.to),
    satisfied: typeof edge.satisfied === "boolean" ? edge.satisfied : null,
    source: safeText(edge.source),
    reason: safeText(edge.reason),
  }));

  return {
    demo: true,
    label: DEMO_LABEL,
    now,
    projects: projectRows,
    repositories: repositoryRows,
    tasks: taskRows,
    edges: edgeRows,
  };
}

function responseBytes(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
}

function etagFor(body) {
  return `"${createHash("sha256").update(body).digest("hex")}"`;
}

function matchesEtag(header, etag) {
  if (typeof header !== "string") return false;
  return header.split(",").some((candidate) => {
    const token = candidate.trim();
    return token === "*" || token === etag || token === `W/${etag}`;
  });
}

function writeResponse(req, res, status, body, contentType, { etag, allow, cacheControl = "no-cache", close = false } = {}) {
  const bytes = responseBytes(body);
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (etag) res.setHeader("ETag", etag);
  if (allow) res.setHeader("Allow", allow);
  if (close) res.setHeader("Connection", "close");
  if (status !== 304) res.setHeader("Content-Length", String(bytes.length));
  if (req.method === "HEAD" || status === 304) {
    res.end();
  } else {
    res.end(bytes);
  }
}

function expectedHost(req, server) {
  const address = server.address();
  const host = req.headers.host;
  if (!address || typeof address !== "object" || typeof host !== "string") return false;
  const normalized = host.toLowerCase();
  return normalized === `127.0.0.1:${address.port}` || normalized === `localhost:${address.port}`;
}

function pathFromTarget(target) {
  if (typeof target !== "string" || target.length > 2_048 || !target.startsWith("/") || target.startsWith("//")) {
    return null;
  }
  if (target.includes("\\") || target.includes("#")) return null;
  const query = target.indexOf("?");
  const pathname = query < 0 ? target : target.slice(0, query);
  if (pathname.includes("%")) return null;
  return pathname === "/" ? "/index.html" : pathname;
}

async function handleRequest(req, res, server, startedAt, clock) {
  if (!expectedHost(req, server)) {
    req.resume();
    writeResponse(req, res, 400, "Invalid Host header", "text/plain; charset=utf-8", { cacheControl: "no-store", close: true });
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    req.resume();
    writeResponse(req, res, 405, "Method not allowed", "text/plain; charset=utf-8", {
      allow: "GET, HEAD",
      cacheControl: "no-store",
      close: true,
    });
    return;
  }

  const pathname = pathFromTarget(req.url);
  if (pathname === null) {
    writeResponse(req, res, 400, "Invalid request target", "text/plain; charset=utf-8", { cacheControl: "no-store" });
    return;
  }

  if (pathname === "/api/demo.json") {
    const elapsedSeconds = Math.floor(Math.max(0, clock() - startedAt) / TICK_MS) * (TICK_MS / 1_000);
    const body = responseBytes(JSON.stringify(projectSnapshot(elapsedSeconds)));
    const etag = etagFor(body);
    if (matchesEtag(req.headers["if-none-match"], etag)) {
      writeResponse(req, res, 304, Buffer.alloc(0), "application/json; charset=utf-8", { etag });
      return;
    }
    writeResponse(req, res, 200, body, "application/json; charset=utf-8", { etag });
    return;
  }

  const asset = ASSETS.get(pathname);
  if (!asset) {
    writeResponse(req, res, 404, "Not found", "text/plain; charset=utf-8", { cacheControl: "no-store" });
    return;
  }

  let body;
  try {
    body = await readFile(path.join(ROOT, asset[0]));
  } catch {
    writeResponse(req, res, 404, "Not found", "text/plain; charset=utf-8", { cacheControl: "no-store" });
    return;
  }
  const etag = etagFor(body);
  if (matchesEtag(req.headers["if-none-match"], etag)) {
    writeResponse(req, res, 304, Buffer.alloc(0), asset[1], { etag });
    return;
  }
  writeResponse(req, res, 200, body, asset[1], { etag });
}

/** Create an unbound server. Callers choose the listener port; CLI startup binds only to 127.0.0.1. */
export function createOverviewServer({ clock = Date.now } = {}) {
  if (typeof clock !== "function") throw new TypeError("clock must be a function");
  const startedAt = clock();
  const server = createServer((req, res) => {
    void handleRequest(req, res, server, startedAt, clock).catch(() => {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      writeResponse(req, res, 500, "Internal server error", "text/plain; charset=utf-8", { cacheControl: "no-store" });
    });
  });
  return server;
}

function parsePort(args) {
  if (args.length === 0) return DEFAULT_PORT;
  if (args.length !== 1 || !/^[1-9]\d{0,4}$/.test(args[0])) return null;
  const port = Number(args[0]);
  return port <= 65_535 ? port : null;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = parsePort(process.argv.slice(2));
  if (port === null) {
    process.stderr.write("Usage: node server.mjs [port 1-65535]\n");
    process.exitCode = 2;
  } else {
    const server = createOverviewServer();
    server.once("error", (error) => {
      process.stderr.write(`Unable to listen on 127.0.0.1:${port}: ${error.message}\n`);
      process.exitCode = 1;
    });
    server.listen(port, "127.0.0.1", () => {
      process.stdout.write(`Xpotato Hub demo listening at http://127.0.0.1:${port}/\n`);
    });
  }
}
