import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { demoFrame, edges, projects, repositories, tasks } from "./demo.mjs";
import { overviewSnapshot } from "./application/progress.mjs";
import { probeGitHubCI, probeGitHubReviewFiles } from "./adapters/github-readonly.mjs";
import { parseGitHubPullNumber, parseGitHubReviewFilesQuery } from "./domain/github-review.mjs";
import { githubCanaryOptions } from "./github-canary.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 4173;
const TICK_MS = 5_000;
const catalog = {projects, repositories, tasks, edges};

const ASSETS = new Map([
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.mjs", ["app.mjs", "text/javascript; charset=utf-8"]],
  ["/views.mjs", ["views.mjs", "text/javascript; charset=utf-8"]],
  ["/demo.mjs", ["demo.mjs", "text/javascript; charset=utf-8"]],
  ["/model.mjs", ["model.mjs", "text/javascript; charset=utf-8"]],
  ["/layout-check.html", ["layout-check.html", "text/html; charset=utf-8"]],
  ["/layout-check.mjs", ["layout-check.mjs", "text/javascript; charset=utf-8"]],
  ["/integration-check.html", ["integration-check.html", "text/html; charset=utf-8"]],
  ["/integration-check.mjs", ["integration-check.mjs", "text/javascript; charset=utf-8"]],
  ["/review.html", ["review.html", "text/html; charset=utf-8"]],
  ["/simulation/ui/index.html", ["simulation/ui/index.html", "text/html; charset=utf-8"]],
  ["/simulation/ui/layout-check.html", ["simulation/ui/layout-check.html", "text/html; charset=utf-8"]],
  ["/simulation/ui/layout-check.js", ["simulation/ui/layout-check.js", "text/javascript; charset=utf-8"]],
  ["/simulation/ui/lab.css", ["simulation/ui/lab.css", "text/css; charset=utf-8"]],
  ["/ui/progress.css", ["ui/progress.css", "text/css; charset=utf-8"]],
  ["/ui/branch.css", ["ui/branch.css", "text/css; charset=utf-8"]],
  ["/ui/github-review.css", ["ui/github-review.css", "text/css; charset=utf-8"]],
  ["/branch-check.html", ["branch-check.html", "text/html; charset=utf-8"]],
  ["/overview-check.html", ["overview-check.html", "text/html; charset=utf-8"]],
  ["/navigation-check.html", ["navigation-check.html", "text/html; charset=utf-8"]],
  ["/zoom-check.html", ["zoom-check.html", "text/html; charset=utf-8"]],
]);
for (const module of [
  "domain/activity.mjs", "domain/graph.mjs", "adapters/synthetic.mjs",
  "domain/ci-evidence.mjs", "adapters/synthetic-ci.mjs",
  "domain/history.mjs", "application/history.mjs", "ui/history.mjs", "adapters/history-demo.mjs",
  "application/progress.mjs", "application/map-route.mjs", "application/review-route.mjs", "simulation/fixtures.mjs",
  "ui/views.mjs", "ui/graph.mjs", "ui/panel.mjs", "ui/review-context.mjs",
  "ui/navigation.mjs", "navigation-check.mjs",
  "ui/branch-layout.mjs", "ui/branch-diagram.mjs", "branch-check.mjs", "overview-check.mjs",
  "ui/branch-zoom.mjs", "ui/branch-pinch.mjs", "ui/branch-scale.mjs", "zoom-check.mjs",
  "review.mjs", "ui/github-review.mjs", "domain/github-review.mjs",
  "simulation/application.mjs", "simulation/domain.mjs", "simulation/session.mjs",
  "simulation/ui/lab.mjs", "simulation/ui/labels.mjs",
]) ASSETS.set("/" + module, [module, "text/javascript; charset=utf-8"]);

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

function writeResponse(req, res, status, body, contentType, {
  etag, allow, cacheControl = "no-cache", close = false, standalone = false, reviewPage = false,
} = {}) {
  const bytes = responseBytes(body);
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("X-Content-Type-Options", "nosniff");
  // The standalone document carries its import map and modules in the HTML.
  const scripts = standalone ? "'unsafe-inline' data:" : "'self'";
  res.setHeader("Content-Security-Policy",
    "default-src 'none'; script-src " + scripts + "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "frame-src 'self'; frame-ancestors 'self'; connect-src " + (reviewPage ? "'self'" : "'none'") +
    "; form-action 'none'; base-uri 'none'");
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

function expectedHost(req) {
  const port = req.socket.localPort;
  const host = req.headers.host;
  if (!Number.isInteger(port) || typeof host !== "string") return false;
  const normalized = host.toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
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

function createGitHubReviewReader(env, fetchImpl, clock, reviewRepo) {
  const credentials = githubCanaryOptions(env);
  if (env.HUB_GITHUB_LIVE_REVIEW_ENABLED !== "1" || !credentials.binding.enabled) return null;
  let reading = false;
  return async (pr, expectedFiles) => {
    if (reading) return null;
    reading = true;
    try {
      const options = {...credentials, pr, fetchImpl, now: clock, expectedRepositorySlug: reviewRepo};
      if (expectedFiles) return await probeGitHubReviewFiles(options, expectedFiles);
      const result = await probeGitHubCI(options);
      if (!["observed", "no-checks"].includes(result.status) || !result.pull?.title) return null;
      const {installationId, ownerId} = credentials.binding;
      const {pullId, number, title, baseRef, baseSha, headRef, headSha} = result.pull;
      const checks = result.checkRuns.map(row => ({name: row.name, status: row.conclusion ?? "pending"}));
      for (const row of result.commitStatuses) {
        checks.push({name: row.context, status: row.state});
      }
      return {status: result.status, number, title, repository: result.repositorySlug,
        installationId, repositoryId: result.repositoryId, ownerId, pullId,
        baseRef, baseSha, headRef, headSha, observedAt: result.observedAt, checks};
    } finally {
      reading = false;
    }
  };
}

async function serveGitHubReview(req, res, readReview, filesRequest, target) {
  const unavailable = {status: "unavailable"};
  const reply = (status, body = unavailable, allow) => writeResponse(req, res, status,
    JSON.stringify(body), "application/json; charset=utf-8", {cacheControl: "no-store", allow});
  req.resume();
  if (!readReview) return reply(404);
  if (req.method !== "GET") return reply(405, unavailable, "GET");

  const {origin, "sec-fetch-site": fetchSite, "x-hub-review": marker} = req.headers;
  const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
  if (!local || marker !== "1" || (origin !== undefined && origin !== `http://${req.headers.host.toLowerCase()}`) ||
    (fetchSite !== undefined && fetchSite !== "same-origin")) return reply(403);

  if (filesRequest) {
    const prefix = "/api/github-review-files?";
    const expected = target.startsWith(prefix) ? parseGitHubReviewFilesQuery(target.slice(prefix.length)) : null;
    if (expected === null) return reply(400);
    const observation = await readReview(expected.number, expected);
    if (observation?.status === "bounds-mismatch") return reply(409, observation);
    return observation?.status === "observed" ? reply(200, observation) : reply(503);
  }

  const prefix = "/api/github-review?pr=";
  const pr = target.startsWith(prefix) ? parseGitHubPullNumber(target.slice(prefix.length)) : null;
  if (pr === null) return reply(400);
  const observation = await readReview(pr);
  return observation ? reply(200, observation) : reply(503);
}

async function handleRequest(req, res, target, startedAt, clock, readReview) {
  if (!expectedHost(req)) {
    req.resume();
    writeResponse(req, res, 400, "Invalid Host header", "text/plain; charset=utf-8", { cacheControl: "no-store", close: true });
    return;
  }

  const pathname = pathFromTarget(target);
  const filesRequest = pathname === "/api/github-review-files";
  if (pathname === "/api/github-review" || filesRequest) {
    await serveGitHubReview(req, res, readReview, filesRequest, target);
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

  if (pathname === null) {
    writeResponse(req, res, 400, "Invalid request target", "text/plain; charset=utf-8", { cacheControl: "no-store" });
    return;
  }

  if (pathname === "/api/demo.json") {
    const elapsedSeconds = Math.floor(Math.max(0, clock() - startedAt) / TICK_MS) * (TICK_MS / 1_000);
    const body = responseBytes(JSON.stringify(overviewSnapshot(demoFrame(elapsedSeconds), catalog)));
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
  const options = {etag, standalone: pathname === "/simulation/ui/index.html", reviewPage: pathname === "/review.html"};
  if (matchesEtag(req.headers["if-none-match"], etag)) {
    writeResponse(req, res, 304, Buffer.alloc(0), asset[1], options);
    return;
  }
  writeResponse(req, res, 200, body, asset[1], options);
}

export function createOverviewRequestHandler({ clock = Date.now, env = process.env, fetchImpl, reviewRepo } = {}) {
  if (typeof clock !== "function") throw new TypeError("clock must be a function");
  const startedAt = clock();
  const readReview = createGitHubReviewReader(env, fetchImpl, clock, reviewRepo);
  return (req, res, target = req.url) => handleRequest(req, res, target, startedAt, clock, readReview).catch(() => {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    writeResponse(req, res, 500, "Internal server error", "text/plain; charset=utf-8", { cacheControl: "no-store" });
  });
}

/** Create an unbound server. Callers choose the listener port; CLI startup binds only to 127.0.0.1. */
export function createOverviewServer(options) {
  return createServer(createOverviewRequestHandler(options));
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
