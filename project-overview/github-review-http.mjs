import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { projectAsset } from "./browser-assets.mjs";
import { parseGitHubPullNumber, parseGitHubReviewFilesQuery } from "./domain/github-review.mjs";

export function responseBytes(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
}

export function etagFor(body) {
  return `"${createHash("sha256").update(body).digest("hex")}"`;
}

export function matchesEtag(header, etag) {
  if (typeof header !== "string") return false;
  return header.split(",").some((candidate) => {
    const token = candidate.trim();
    return token === "*" || token === etag || token === `W/${etag}`;
  });
}

export function writeResponse(req, res, status, body, contentType, {
  etag, allow, cacheControl = "no-cache", close = false, scripts = "'self'", reviewPage = false,
} = {}) {
  const bytes = responseBytes(body);
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("X-Content-Type-Options", "nosniff");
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

export function expectedHost(req) {
  const port = req.socket.localPort;
  const host = req.headers.host;
  if (!Number.isInteger(port) || typeof host !== "string") return false;
  const normalized = host.toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

export function pathFromTarget(target) {
  if (typeof target !== "string" || target.length > 2_048 || !target.startsWith("/") || target.startsWith("//")) {
    return null;
  }
  if (target.includes("\\") || target.includes("#")) return null;
  const query = target.indexOf("?");
  const pathname = query < 0 ? target : target.slice(0, query);
  if (pathname.includes("%")) return null;
  return pathname;
}

export async function serveGitHubReview(req, res, readReview, filesRequest, target) {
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

export async function serveAsset(req, res, filename, contentType, options) {
  let body;
  try {
    body = await readFile(new URL(filename, import.meta.url));
  } catch {
    return notFound(req, res);
  }
  const etag = etagFor(body);
  const fresh = matchesEtag(req.headers["if-none-match"], etag);
  writeResponse(req, res, fresh ? 304 : 200, body, contentType, {...options, etag});
}

export function notFound(req, res) {
  writeResponse(req, res, 404, "Not found", "text/plain; charset=utf-8", {cacheControl: "no-store"});
}

export function withHttpErrors(handle) {
  return (req, res, target = req.url) => handle(req, res, target).catch(() => {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    writeResponse(req, res, 500, "Internal server error", "text/plain; charset=utf-8", {cacheControl: "no-store"});
  });
}

export function createGitHubReviewRequestHandler(readReview) {
  return withHttpErrors(async (req, res, target) => {
    if (!expectedHost(req)) {
      req.resume();
      return writeResponse(req, res, 400, "Invalid Host header", "text/plain; charset=utf-8",
        {cacheControl: "no-store", close: true});
    }
    const pathname = pathFromTarget(target);
    const filesRequest = pathname === "/api/github-review-files";
    if (pathname === "/api/github-review" || filesRequest) {
      return serveGitHubReview(req, res, readReview, filesRequest, target);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      req.resume();
      return writeResponse(req, res, 405, "Method not allowed", "text/plain; charset=utf-8",
        {allow: "GET, HEAD", cacheControl: "no-store", close: true});
    }
    if (pathname === null) {
      return writeResponse(req, res, 400, "Invalid request target", "text/plain; charset=utf-8",
        {cacheControl: "no-store"});
    }
    const reviewPage = pathname === "/review.html";
    if (reviewPage) {
      const params = new URLSearchParams(target.slice(pathname.length));
      if (params.get("source") !== "github" || parseGitHubPullNumber(params.get("pr")) === null ||
        params.size !== (params.has("task") ? 3 : 2)) return notFound(req, res);
    }
    const asset = projectAsset("/project" + target);
    if (!asset || (asset[0].endsWith(".html") && !reviewPage)) return notFound(req, res);
    return serveAsset(req, res, ...asset, {reviewPage});
  });
}
