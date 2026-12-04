import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { demoFrame, edges, projects, repositories, tasks } from "./demo.mjs";
import { overviewSnapshot } from "./application/progress.mjs";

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
  ["/ui/progress.css", ["ui/progress.css", "text/css; charset=utf-8"]],
]);
for (const module of [
  "domain/activity.mjs", "domain/graph.mjs", "adapters/synthetic.mjs",
  "application/progress.mjs", "ui/views.mjs", "ui/graph.mjs", "ui/panel.mjs",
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
