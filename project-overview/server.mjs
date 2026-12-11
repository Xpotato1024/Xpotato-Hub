import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { demoFrame, edges, projects, repositories, tasks } from "./demo.mjs";
import { overviewSnapshot } from "./application/progress.mjs";
import { createGitHubReviewReader } from "./github-readers.mjs";
export { createGitHubProgressReader, createGitHubReviewReader, projectCurrentHeadCI } from "./github-readers.mjs";
import {
  etagFor, expectedHost, matchesEtag, notFound, pathFromTarget, responseBytes, serveAsset,
  serveGitHubReview, withHttpErrors, writeResponse,
} from "./github-review-http.mjs";
import { browserAssets } from "./browser-assets.mjs";
import { fixtureBrowserAssets } from "./adapters/fixture-browser-assets.mjs";

const DEFAULT_PORT = 4173;
const TICK_MS = 5_000;
const catalog = {projects, repositories, tasks, edges};

const ASSETS = new Map([
  ...browserAssets,
  ...fixtureBrowserAssets,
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

async function handleRequest(req, res, target, startedAt, clock, readReview) {
  if (!expectedHost(req)) {
    req.resume();
    writeResponse(req, res, 400, "Invalid Host header", "text/plain; charset=utf-8", { cacheControl: "no-store", close: true });
    return;
  }

  const requestPath = pathFromTarget(target);
  const pathname = requestPath === "/" ? "/index.html" : requestPath;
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
  if (!asset) return notFound(req, res);
  return serveAsset(req, res, ...asset, {
    scripts: pathname === "/simulation/ui/index.html" ? "'unsafe-inline' data:" : undefined,
    reviewPage: ["/index.html", "/work.html", "/review.html"].includes(pathname),
  });
}

export function createOverviewRequestHandler({
  clock = Date.now, env = process.env, fetchImpl, reviewRepo, expectedVisibility,
  readReview = createGitHubReviewReader(env, fetchImpl, clock, reviewRepo, expectedVisibility),
} = {}) {
  if (typeof clock !== "function") throw new TypeError("clock must be a function");
  const startedAt = clock();
  return withHttpErrors((req, res, target) => handleRequest(req, res, target, startedAt, clock, readReview));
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
