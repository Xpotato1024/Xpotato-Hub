import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { demoFrame, edges, projects, repositories, tasks } from "./demo.mjs";
import { overviewSnapshot } from "./application/progress.mjs";
import { probeGitHubCI, probeGitHubReviewFiles } from "./adapters/github-readonly.mjs";
import { parseGitHubPullNumber, parseGitHubReviewFilesQuery } from "./domain/github-review.mjs";
import { browserAssets } from "./browser-assets.mjs";
import { githubCanaryOptions } from "./github-canary.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 4173;
const TICK_MS = 5_000;
const catalog = {projects, repositories, tasks, edges};

const ASSETS = new Map([
  ...browserAssets,
  ["/adapters/ui-fixture.mjs", ["adapters/ui-fixture.mjs", "text/javascript; charset=utf-8"]],
  ["/layout-check.html", ["layout-check.html", "text/html; charset=utf-8"]],
  ["/layout-check.mjs", ["layout-check.mjs", "text/javascript; charset=utf-8"]],
  ["/integration-check.html", ["integration-check.html", "text/html; charset=utf-8"]],
  ["/review-check-link.mjs", ["review-check-link.mjs", "text/javascript; charset=utf-8"]],
  ["/integration-check.mjs", ["integration-check.mjs", "text/javascript; charset=utf-8"]],
  ["/simulation/ui/index.html", ["simulation/ui/index.html", "text/html; charset=utf-8"]],
  ["/simulation/ui/layout-check.html", ["simulation/ui/layout-check.html", "text/html; charset=utf-8"]],
  ["/simulation/ui/layout-check.js", ["simulation/ui/layout-check.js", "text/javascript; charset=utf-8"]],
  ["/branch-check.html", ["branch-check.html", "text/html; charset=utf-8"]],
  ["/overview-check.html", ["overview-check.html", "text/html; charset=utf-8"]],
  ["/navigation-check.html", ["navigation-check.html", "text/html; charset=utf-8"]],
  ["/zoom-check.html", ["zoom-check.html", "text/html; charset=utf-8"]],
]);
for (const name of ["navigation", "branch", "overview", "zoom"]) {
  ASSETS.set("/" + name + "-check.mjs", [name + "-check.mjs", "text/javascript; charset=utf-8"]);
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

// Display only: no conclusion here is a merge permit, and missing provider
// inventory or required-policy reads never become a successful result.
export function projectCurrentHeadCI(observation, pr, now) {
  const fallback = {pr, state:"unavailable"};
  if (!["observed", "no-checks"].includes(observation?.status) ||
      observation.pull?.number !== pr || observation.pull?.state !== "open" ||
      !/^[a-f0-9]{40}$/u.test(observation.pull?.headSha ?? "") ||
      !Number.isSafeInteger(observation.observedAt) || !Number.isSafeInteger(observation.expiresAt) ||
      !(observation.observedAt <= now && now < observation.expiresAt) ||
      !Array.isArray(observation.checkRuns) || !Array.isArray(observation.commitStatuses)) return fallback;
  const statuses = [
    ...observation.checkRuns.map(check => check.state === "completed" ? check.conclusion : check.state),
    ...observation.commitStatuses.map(check => check.state),
  ];
  const failed = new Set(["failure", "error", "timed_out", "action_required", "startup_failure"]);
  const active = new Set(["queued", "pending", "in_progress", "requested", "waiting"]);
  const rules = observation.requiredChecks;
  const required = rules?.kind === "verified-required" && Number.isSafeInteger(rules.count) && rules.count > 0 &&
    Number.isSafeInteger(rules.satisfied) && rules.satisfied >= 0 && rules.satisfied <= rules.count;
  const policyKnown = required || (rules?.kind === "verified-none" && rules.count === 0 && rules.satisfied === 0);
  const state = statuses.some(status => failed.has(status)) ? "failed" :
    statuses.includes("cancelled") ? "cancelled" :
    required && rules.satisfied < rules.count ? "required-pending" :
    statuses.some(status => active.has(status)) ? "pending" :
    statuses.includes("skipped") ? "skipped" :
    !policyKnown || statuses.some(status => status !== "success") ? "unavailable" :
    statuses.length ? "passed" : "not-required";
  const progress = required && state !== "unavailable" &&
    rules.progress?.completed === rules.satisfied && rules.progress?.total === rules.count
    ? {completed:rules.satisfied, total:rules.count} : undefined;
  return {...fallback, state, headSha:observation.pull.headSha, observedAt:observation.observedAt,
    expiresAt:observation.expiresAt, ...(progress && {progress})};
}

export function createGitHubProgressReader(env, fetchImpl, clock, reviewRepo) {
  const credentials = githubCanaryOptions(env);
  if (env.HUB_GITHUB_LIVE_REVIEW_ENABLED !== "1" || !credentials.binding.enabled) return null;
  let reading = false;
  return async pr => {
    if (reading) return {pr, state:"unavailable"};
    reading = true;
    try {
      const observation = await probeGitHubCI({...credentials, pr, fetchImpl, now:clock,
        expectedRepositorySlug:reviewRepo, includeRequiredPolicy:true});
      return projectCurrentHeadCI(observation, pr, clock());
    } finally { reading = false; }
  };
}

export function createGitHubReviewReader(env, fetchImpl, clock, reviewRepo, expectedVisibility, includeIntakeEvidence = false) {
  const credentials = githubCanaryOptions(env);
  if (env.HUB_GITHUB_LIVE_REVIEW_ENABLED !== "1" || !credentials.binding.enabled) return null;
  const failedJobEnabled = env.HUB_GITHUB_LIVE_REVIEW_FAILED_JOB === "1";
  let reading = false;
  return async (pr, expectedFiles, expectedReview, manualDisplay = false) => {
    if (reading) return expectedReview ? {status: "unavailable", retryable: true} : null;
    reading = true;
    try {
      const options = {...credentials, pr, fetchImpl, now: clock, expectedRepositorySlug: reviewRepo, expectedVisibility};
      if (expectedFiles) return await probeGitHubReviewFiles(options, expectedFiles);
      const includeFailedJob = failedJobEnabled && manualDisplay === true && expectedReview === undefined &&
        expectedVisibility === undefined && !includeIntakeEvidence;
      const result = await probeGitHubCI({...options, expectedReview, includeFailedJob});
      if (!["observed", "no-checks"].includes(result.status) || !result.pull?.title) {
        if (expectedReview) return {status: "unavailable", retryable: result.retryable === true};
        return expectedVisibility !== undefined ? {status: "unavailable", reason: result.reason ?? "invalid-pull",
          httpStatus: result.httpStatus, operation: result.operation} : null;
      }
      const {installationId, ownerId} = credentials.binding;
      const {pullId, number, title, baseRef, baseSha, headRef, headSha} = result.pull;
      const checks = result.checkRuns.map(row => ({name: row.name, status: row.conclusion ?? "pending"}));
      for (const row of result.commitStatuses) {
        checks.push({name: row.context, status: row.state});
      }
      const job = result.failedJob;
      const failedJob = includeFailedJob && job ? {runId: job.run_id, jobId: job.job_id} : undefined;
      return {status: result.status, number, title, repository: result.repositorySlug,
        installationId, repositoryId: result.repositoryId, ownerId, pullId,
        baseRef, baseSha, headRef, headSha, observedAt: result.observedAt, checks,
        ciTarget: result.pull.revision, expiresAt: result.expiresAt,
        ...(failedJob ? {failedJob} : {}),
        ...(expectedVisibility !== undefined || includeIntakeEvidence ? {pullState: result.pull.state} : {}),
        ...(expectedVisibility !== undefined ? {
          testMerge: result.testMerge, requiredChecks: result.requiredChecks} : {})};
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
  const observation = req.headers["x-hub-review-detail"] === "failed-job"
    ? await readReview(pr, undefined, undefined, true) : await readReview(pr);
  return observation ? reply(observation.status === "unavailable" ? 503 : 200, observation) : reply(503);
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

  if (pathname === "/ui-source.json") {
    if (target !== "/ui-source.json") {
      writeResponse(req, res, 404, "Not found", "text/plain; charset=utf-8", {cacheControl: "no-store"});
      return;
    }
    const origin = req.headers.origin;
    const fetchSite = req.headers["sec-fetch-site"];
    if ((origin !== undefined && origin !== `http://${req.headers.host.toLowerCase()}`) ||
      (fetchSite !== undefined && !["same-origin", "none"].includes(fetchSite))) {
      writeResponse(req, res, 403, JSON.stringify({version: 1, source: "unavailable"}),
        "application/json; charset=utf-8", {cacheControl: "no-store"});
      return;
    }
    writeResponse(req, res, 200, JSON.stringify({version: 1, source: "fixture"}),
      "application/json; charset=utf-8", {cacheControl: "no-store"});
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
  const options = {etag, standalone: pathname === "/simulation/ui/index.html",
    reviewPage: ["/index.html", "/work.html", "/review.html"].includes(pathname)};
  if (matchesEtag(req.headers["if-none-match"], etag)) {
    writeResponse(req, res, 304, Buffer.alloc(0), asset[1], options);
    return;
  }
  writeResponse(req, res, 200, body, asset[1], options);
}

export function createOverviewRequestHandler({
  clock = Date.now, env = process.env, fetchImpl, reviewRepo, expectedVisibility,
  readReview = createGitHubReviewReader(env, fetchImpl, clock, reviewRepo, expectedVisibility),
} = {}) {
  if (typeof clock !== "function") throw new TypeError("clock must be a function");
  const startedAt = clock();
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
      process.stdout.write(`Xpotato Hub demo (synthetic data) listening at http://127.0.0.1:${port}/\n`);
    });
  }
}
